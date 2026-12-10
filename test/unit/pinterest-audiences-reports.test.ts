import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { collect } from "./catalogue";
import { createServer } from "../../src/server";
import { mergeTotalRows, reportChunks, reportTotals } from "../../src/platforms/pinterest/report-merge";
import { pinTranscodeWait } from "../../src/platforms/pinterest/writes";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function overMcp(name: string, args: Record<string, unknown>) {
  const server = createServer({ logLevel: "error", accessToken: "fixture" } as never);
  const client = new Client({ name: "report-test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const r = (await client.callTool({ name, arguments: args })) as any;
    return { ...JSON.parse(r.content[0].text), isError: r.isError };
  } finally {
    await client.close();
    await server.close();
  }
}

function caller(config: Record<string, unknown> = { accessToken: "fixture" }) {
  const tools = collect("pinterest_ads", config);
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await tools.find((t) => t.name === name)!.handler(args)) as any;
    return { ...JSON.parse(r.content[0].text), isError: r.isError };
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Pinterest reports", () => {
  it("splits a long period at month ends and recomputes ratios from summed values", () => {
    const chunks = reportChunks("2026-01-01", "2026-12-31", "MONTH");
    expect(chunks).toEqual([
      { startDate: "2026-01-01", endDate: "2026-06-30" },
      { startDate: "2026-07-01", endDate: "2026-12-31" },
    ]);
    const merged = mergeTotalRows(
      [
        { CAMPAIGN_ID: "1", SPEND_IN_MICRO_DOLLAR: 10_000_000, TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: 50_000_000, CHECKOUT_ROAS: 5 },
        { CAMPAIGN_ID: "1", SPEND_IN_MICRO_DOLLAR: 30_000_000, TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: 30_000_000, CHECKOUT_ROAS: 1 },
      ],
      "2026-01-01",
    );
    expect(merged.rows).toEqual([{ CAMPAIGN_ID: "1", SPEND_IN_MICRO_DOLLAR: 40_000_000, TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: 80_000_000, CHECKOUT_ROAS: 2, DATE: "2026-01-01" }]);
    expect(reportTotals([{ CLICKTHROUGH_1: 1, IMPRESSION_1: 10 }, { CLICKTHROUGH_1: 3, IMPRESSION_1: 10 }])?.values.CTR).toBeUndefined();
  });

  it("refuses a resumable job longer than Pinterest allows before any request", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const r = await overMcp("pinterest_run_report", { adAccountId: "123", startDate: "2026-01-01", endDate: "2026-12-31", waitForReport: false });
    expect(r.isError).toBe(true);
    expect(r.error).toContain("185 days");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reads only the ads of delivering campaigns for an ad report, in any status, and returns totals", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      urls.push(url.pathname + url.search);
      if (url.pathname.endsWith("/campaigns/analytics")) return Response.json([{ CAMPAIGN_ID: "10", SPEND_IN_DOLLAR: 5, IMPRESSION_1: 100 }, { CAMPAIGN_ID: "11", SPEND_IN_DOLLAR: 0, IMPRESSION_1: 0 }]);
      if (url.pathname.endsWith("/campaigns")) return Response.json({ items: [{ id: "10" }, { id: "11" }], bookmark: null });
      if (url.pathname.endsWith("/ads/analytics")) return Response.json([{ AD_ID: "20", SPEND_IN_DOLLAR: 5, IMPRESSION_1: 100, CLICKTHROUGH_1: 4 }]);
      if (url.pathname.endsWith("/ads")) return Response.json({ items: [{ id: "20" }], bookmark: null });
      return Response.json({ id: "123" });
    }));
    const r = await overMcp("pinterest_run_report", { adAccountId: "123", level: "AD", startDate: "2026-11-01", endDate: "2026-11-07", granularity: "TOTAL" });
    expect(r.isError, JSON.stringify(r)).not.toBe(true);
    expect(r.rows).toHaveLength(1);
    expect(r.totals.values).toMatchObject({ SPEND_IN_DOLLAR: 5, IMPRESSION_1: 100, CLICKTHROUGH_1: 4 });
    const campaignList = urls.find((u) => /\/campaigns\?/.test(u))!;
    expect(campaignList).toContain("entity_statuses=ACTIVE");
    expect(campaignList).toContain("ARCHIVED");
    const adList = urls.find((u) => /\/ads\?/.test(u))!;
    expect(adList).toContain("campaign_ids=10");
    expect(adList).not.toContain("11");
  });
});

describe("Pinterest keywords, tags and audiences", () => {
  it("previews keywords and refuses positive keywords on a campaign", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const call = caller();
    const ok = await call("pinterest_create_keywords", { adAccountId: "123", level: "ad_group", adGroupId: "300", keywords: [{ value: "linen shirt", matchType: "PHRASE" }] });
    expect(ok).toMatchObject({ applied: false, path: "/ad_accounts/123/keywords", payload: { parent_id: "300", keywords: [{ value: "linen shirt", match_type: "PHRASE" }] } });
    const refused = await call("pinterest_create_keywords", { adAccountId: "123", level: "campaign", campaignId: "200", keywords: [{ value: "linen", matchType: "BROAD" }] });
    expect(refused.isError).toBe(true);
    expect(refused.error).toContain("_NEGATIVE");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports per-keyword errors as rejected and never posts twice", async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => Response.json(init?.method === "POST" ? { keywords: [], errors: [{ error_messages: ["invalid"] }] } : { id: "300" }));
    vi.stubGlobal("fetch", fetcher);
    const r = await caller()("pinterest_create_keywords", { adAccountId: "123", level: "ad_group", adGroupId: "300", keywords: [{ value: "x", matchType: "EXACT" }], confirm: true });
    expect(r).toMatchObject({ isError: true, applied: false, outcome: "rejected" });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("hashes customer-list members, previews counts only and sends phones as records_v2", async () => {
    let body: any;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        body = JSON.parse(String(init.body));
        return Response.json({ id: "900", status: "PROCESSING" });
      }
      return Response.json({ id: "900", name: "Buyers", ad_account_id: "123" });
    }));
    const call = caller();
    const members = [{ email: " Person@Example.com " }, { phone: "+1 555 555 0100" }];
    const preview = await call("pinterest_create_customer_list", { adAccountId: "123", name: "Buyers", members });
    expect(preview.payload).toEqual({ name: "Buyers", format: "records_v2", members: 2, emails: 1, phones: 1 });
    expect(JSON.stringify(preview)).not.toContain("example.com");
    const done = await call("pinterest_create_customer_list", { adAccountId: "123", name: "Buyers", members, confirm: true });
    expect(done).toMatchObject({ applied: true, id: "900", verification: { confirmed: true } });
    expect(body.records_v2).toEqual([{ email: sha("person@example.com") }, { hashed_phone_number: sha("15555550100") }]);
  });

  it("refuses audience rules Pinterest rejects before any request", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const call = caller();
    const visitor = await call("pinterest_create_audience", { adAccountId: "123", name: "Visitors", audienceType: "VISITOR", rule: { visitor_source_id: ["555"] } });
    expect(visitor.error).toContain("one tag ID string");
    const engagement = await call("pinterest_create_audience", { adAccountId: "123", name: "Engaged", audienceType: "ENGAGEMENT", rule: { engagement_type: "click", retention_days: 30 } });
    expect(engagement.error).toContain("lookback_window");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports a 4xx answer to a confirmed write as rejected", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? Response.json({ code: 29, message: "Not allowed" }, { status: 403 }) : Response.json({ id: "123" }))));
    const tag = await caller()("pinterest_create_conversion_tag", { adAccountId: "123", name: "Site", confirm: true });
    expect(tag).toMatchObject({ isError: true, applied: false, outcome: "rejected" });
    expect(tag.error).toContain("HTTP 403");
  });

  it("validates a LEADS campaign against the schema as SALES and keeps LEADS in the request", async () => {
    const r = await caller()("pinterest_create_campaign", { adAccountId: "123", name: "Leads", objective: "LEADS", dailyBudget: 10 });
    expect(r.isError, JSON.stringify(r)).not.toBe(true);
    expect(r.payload.objective_type).toBe("LEADS");
  });

  it("waits for a fresh video Pin to be transcoded before the single ad creation", async () => {
    pinTranscodeWait.ms = 0;
    let pinReads = 0;
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({ items: [{ data: { id: "444", ad_group_id: "300", pin_id: "400", status: "PAUSED", creative_type: "VIDEO" } }] });
      if (String(input).includes("/pins/400")) return Response.json({ id: "400", media: { media_type: "video", duration: ++pinReads > 2 ? 6000 : null } });
      if (String(input).includes("/ad_groups/300")) return Response.json({ id: "300" });
      return Response.json({ id: "123" });
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      await caller()("pinterest_create_ad", { adAccountId: "123", adGroupId: "300", pinId: "400", configuration: { creative_type: "VIDEO" }, confirm: true });
    } finally {
      pinTranscodeWait.ms = 5_000;
    }
    expect(pinReads).toBe(3);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });
});

describe("Pinterest ad preview", () => {
  it("returns the Pin ready to draw and Pinterest's preview page", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") return Response.json({ url: "https://ads.pinterest.com/preview/abc" });
      if (url.includes("/pins/400")) {
        return Response.json({ id: "400", title: "Linen shirt", media: { media_type: "image", images: { originals: { url: "https://i.pinimg.com/originals/a.jpg" }, "1200x": { url: "https://i.pinimg.com/1200x/a.jpg", width: 1200, height: 1800 } } } });
      }
      return Response.json({ id: "444", ad_account_id: "123", pin_id: "400", creative_type: "REGULAR", destination_url: "https://www.example.com/shirt", customizable_cta_type: "SHOP_NOW" });
    }));
    const r = await caller()("pinterest_get_ad_preview", { adAccountId: "123", adId: "444" });
    expect(r.render).toMatchObject({ mediaType: "image", image: { url: "https://i.pinimg.com/1200x/a.jpg" }, domain: "example.com", callToAction: "Shop now", title: "Linen shirt" });
    expect(r.previews[0].url).toBe("https://ads.pinterest.com/preview/abc");
  });

  it("warns on a collection ad without asking for a preview", async () => {
    const fetcher = vi.fn(async () => Response.json({ id: "444", ad_account_id: "123", pin_id: "400", creative_type: "COLLECTION" }));
    vi.stubGlobal("fetch", fetcher);
    const r = await caller()("pinterest_get_ad_preview", { adAccountId: "123", adId: "444" });
    expect(r.warnings[0].message).toContain("collection");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
