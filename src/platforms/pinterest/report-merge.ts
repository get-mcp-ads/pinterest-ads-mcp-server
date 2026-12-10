/**
 * pinterest-ads-mcp-server: an open-source MCP server for the Pinterest Ads API.
 * Copyright 2026 GetMCPAds. https://www.getmcpads.com
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pinterest reporting jobs cover at most 185 days: longer periods are split,
 * and totals are recomputed from summed values.
 */
import type { PinterestGranularity, PinterestReportRow } from "./types.js";

export const ASYNC_REPORT_MAX_DAYS = 185;

const DAY_MS = 24 * 60 * 60 * 1000;

const NON_ADDITIVE = /(ROAS|CTR|CPC|CPM|CPA|CPV|COST_PER|RATE|AVG|AVERAGE|FREQUENCY|REACH|PERCENT|ECPM|ECPC|ECTR|ECPV|_PCT|ROI)/;
const IDENTITY = /(_ID|_NAME|_STATUS|_TYPE|_VALUE_NAME|^TARGETING_VALUE|_TAG)$/;
const SKIPPED = new Set(["DATE", "DATE_RANGE"]);

type RatioRule = { column: string; compute: (sum: (column: string) => number | null) => number | null; needs: string[] };

const spendMicro = (sum: (column: string) => number | null): number | null => {
  const micro = sum("SPEND_IN_MICRO_DOLLAR");
  if (micro !== null) return micro;
  const dollars = sum("SPEND_IN_DOLLAR");
  return dollars === null ? null : dollars * 1_000_000;
};

const divide = (numerator: number | null, denominator: number | null): number | null =>
  numerator === null || denominator === null || denominator === 0 ? null : numerator / denominator;

const RATIO_RULES: RatioRule[] = [
  { column: "CHECKOUT_ROAS", needs: ["TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR", "SPEND_IN_MICRO_DOLLAR"], compute: (sum) => divide(sum("TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR"), spendMicro(sum)) },
  { column: "WEB_CHECKOUT_ROAS", needs: ["TOTAL_WEB_CHECKOUT_VALUE_IN_MICRO_DOLLAR", "SPEND_IN_MICRO_DOLLAR"], compute: (sum) => divide(sum("TOTAL_WEB_CHECKOUT_VALUE_IN_MICRO_DOLLAR"), spendMicro(sum)) },
  { column: "CTR", needs: ["CLICKTHROUGH_1", "IMPRESSION_1"], compute: (sum) => divide(sum("CLICKTHROUGH_1"), sum("IMPRESSION_1")) },
  { column: "CPC_IN_MICRO_DOLLAR", needs: ["SPEND_IN_MICRO_DOLLAR", "CLICKTHROUGH_1"], compute: (sum) => divide(spendMicro(sum), sum("CLICKTHROUGH_1")) },
  { column: "CPM_IN_MICRO_DOLLAR", needs: ["SPEND_IN_MICRO_DOLLAR", "IMPRESSION_1"], compute: (sum) => {
    const micro = spendMicro(sum);
    return divide(micro === null ? null : micro * 1000, sum("IMPRESSION_1"));
  } },
];

const RULES_BY_COLUMN = new Map(RATIO_RULES.map((rule) => [rule.column, rule]));

export function isNonAdditive(column: string): boolean {
  return NON_ADDITIVE.test(column) && !column.startsWith("TOTAL_") && !column.startsWith("SPEND_");
}

function isIdentity(column: string, value: unknown): boolean {
  return IDENTITY.test(column) || typeof value === "string";
}

function parseDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function formatDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function endsPeriod(date: Date, granularity: PinterestGranularity): boolean {
  if (granularity === "WEEK") return date.getUTCDay() === 0;
  if (granularity === "MONTH") return new Date(date.getTime() + DAY_MS).getUTCDate() === 1;
  return true;
}

export function reportChunks(startDate: string, endDate: string, granularity: PinterestGranularity, maxDays = ASYNC_REPORT_MAX_DAYS) {
  const chunks: Array<{ startDate: string; endDate: string }> = [];
  const finalEnd = parseDate(endDate);
  let cursor = parseDate(startDate);
  while (cursor <= finalEnd) {
    let chunkEnd = new Date(Math.min(cursor.getTime() + (maxDays - 1) * DAY_MS, finalEnd.getTime()));
    if (chunkEnd < finalEnd) {
      while (chunkEnd > cursor && !endsPeriod(chunkEnd, granularity)) chunkEnd = new Date(chunkEnd.getTime() - DAY_MS);
    }
    chunks.push({ startDate: formatDate(cursor), endDate: formatDate(chunkEnd) });
    cursor = new Date(chunkEnd.getTime() + DAY_MS);
  }
  return chunks;
}

export function ratioDependencies(columns: string[]): string[] {
  const extra = new Set<string>();
  for (const column of columns) {
    for (const need of RULES_BY_COLUMN.get(column)?.needs ?? []) {
      if (!columns.includes(need)) extra.add(need);
    }
  }
  return [...extra];
}

function rowKey(row: PinterestReportRow): string {
  const parts = Object.entries(row)
    .filter(([column, value]) => !SKIPPED.has(column) && !column.startsWith("_") && isIdentity(column, value))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([column, value]) => `${column}=${String(value)}`);
  return parts.join("|");
}

function summed(rows: PinterestReportRow[]) {
  const sums = new Map<string, number>();
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (typeof value !== "number" || column.startsWith("_") || isIdentity(column, value) || isNonAdditive(column)) continue;
      sums.set(column, (sums.get(column) ?? 0) + value);
    }
  }
  return (column: string): number | null => sums.has(column) ? sums.get(column)! : null;
}

function collapse(rows: PinterestReportRow[], identity: PinterestReportRow, unresolved: Set<string>): PinterestReportRow {
  const sum = summed(rows);
  const merged: PinterestReportRow = { ...identity };
  const columns = new Set(rows.flatMap((row) => Object.keys(row)));
  for (const column of columns) {
    if (column.startsWith("_") || SKIPPED.has(column) || column in identity) continue;
    if (!isNonAdditive(column)) {
      const value = sum(column);
      if (value !== null) merged[column] = value;
      continue;
    }
    const microColumn = column.endsWith("_IN_DOLLAR") ? column.replace(/_IN_DOLLAR$/, "_IN_MICRO_DOLLAR") : column;
    const rule = RULES_BY_COLUMN.get(microColumn);
    const value = rule ? rule.compute(sum) : null;
    if (!rule) unresolved.add(column);
    merged[column] = value === null ? null : microColumn === column ? value : value / 1_000_000;
  }
  return merged;
}

function identityOf(row: PinterestReportRow): PinterestReportRow {
  return Object.fromEntries(Object.entries(row).filter(([column, value]) => !SKIPPED.has(column) && !column.startsWith("_") && isIdentity(column, value)));
}

/** Merges per-chunk TOTAL rows into one row per entity; ratios are recomputed from summed numerators and denominators. */
export function mergeTotalRows(rows: PinterestReportRow[], startDate: string) {
  const groups = new Map<string, PinterestReportRow[]>();
  for (const row of rows) {
    const key = rowKey(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const unresolved = new Set<string>();
  const merged = [...groups.values()].map((group) => ({ ...collapse(group, identityOf(group[0]), unresolved), DATE: startDate }));
  return { rows: merged, unresolved: [...unresolved].sort() };
}

/** Totals across every row of the report, before the row limit applies. */
export function reportTotals(rows: PinterestReportRow[]) {
  if (rows.length === 0) return undefined;
  const unresolved = new Set<string>();
  const totals = collapse(rows, {}, unresolved);
  for (const column of unresolved) delete totals[column];
  return { values: totals, rowsAggregated: rows.length, notComputed: [...unresolved].sort() };
}

export function stripColumns(rows: PinterestReportRow[], columns: string[], requested: string[] = []): PinterestReportRow[] {
  if (columns.length === 0) return rows;
  const kept = new Set(requested);
  const drop = new Set(columns.flatMap((column) => [column, column.replace(/_IN_MICRO_DOLLAR$/, "_IN_DOLLAR")]).filter((column) => !kept.has(column)));
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !drop.has(column))));
}
