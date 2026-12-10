/** Copyright 2026 getmcpads. SPDX-License-Identifier: Apache-2.0 */
import { redactPinterestSecrets } from "./privacy.js";
import { z } from "zod";
import { pinterestEffectiveGroup, pinterestSchemaPayload, validatePinterestSettings, validatePinterestGroupBudget, validatePinterestPerformanceSettings } from "./settings.js";
import type { ToolShape } from "../../tool-quality.js";
import { PinterestClient } from "./client.js";
import type { PinterestConfig } from "../../config.js";
import { toMicroCurrency } from "../../core/money.js";
import { registerPinterestVideoUploads } from "./video-upload.js";
import { customerMembers, memberCounts, toDigests } from "./customer-members.js";
import * as validators from "./generated/pinterest/validators.js";
import schemas from "./generated/pinterest/write-schemas.json";

type Row = Record<string, any>;
type Collector = {
  tool: (
    name: string,
    description: string,
    shape: ToolShape,
    handler: (a: Row) => Promise<unknown>,
  ) => void;
};
const id = z
  .string()
  .regex(/^\d+$/, "Pinterest IDs are numeric, without act_ prefixes.")
  .describe("Numeric Pinterest entity ID in the selected advertiser context.");
const native = z
  .record(z.string(), z.unknown())
  .describe(
    "Native Pinterest v5 request fields. Read pinterest_get_write_schema first. Monetary native fields are integer micro currency units.",
  );
const confirm = z
  .boolean()
  .optional()
  .describe(
    "Only true applies the displayed change. Omit for a local preview.",
  );
const amount = z.number().positive().max(1_000_000);
/** Bounded wait for a fresh video Pin to be transcoded before its ad is created. */
const PIN_TRANSCODE_POLLS = 6;
export const pinTranscodeWait = { ms: 5_000 };
/** A 4xx answer to the mutation itself is Pinterest refusing it: nothing was created, unlike a timeout or a 5xx. */
const failureOutcome = (message: string, posted = true) =>
  !posted ? "not_applied" : message.includes("outcome unknown") ? "unknown" : /^Pinterest HTTP 4\d\d:/.test(message) ? "rejected" : "not_applied";
const out = (data: unknown, isError = false, redact = true) => ({
  ...(isError ? { isError: true } : {}),
  content: [
    {
      type: "text" as const,
      text: JSON.stringify(redact ? redactPinterestSecrets(data) : data, null, 2),
    },
  ],
});
const status = z
  .enum(["ACTIVE", "PAUSED", "ARCHIVED"])
  .describe(
    "Requested entity status; ACTIVE can resume real delivery in production.",
  );
export const PINTEREST_EXTENDED_WRITES = new Set([
  "pinterest_update_campaign_configuration",
  "pinterest_create_adgroup",
  "pinterest_update_adgroup_configuration",
  "pinterest_create_ad",
  "pinterest_create_keywords",
  "pinterest_create_collection_ad",
  "pinterest_update_ad",
  "pinterest_update_ad_status",
  "pinterest_create_product_group_promotion",
  "pinterest_update_product_group_promotion",
  "pinterest_create_board",
  "pinterest_update_board",
  "pinterest_create_pin",
  "pinterest_update_pin",
  "pinterest_register_media",
  "pinterest_prepare_video_upload",
  "pinterest_upload_video",
  "pinterest_create_catalog",
  "pinterest_create_catalog_feed",
  "pinterest_update_catalog_feed",
  "pinterest_create_product_group",
  "pinterest_update_product_group",
  "pinterest_batch_catalog_items",
  "pinterest_create_conversion_tag",
  "pinterest_create_customer_list",
  "pinterest_create_audience",
]);
function safe(value: unknown, depth = 0): void {
  if (depth > 25) throw new Error("Specification too deeply nested.");
  if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      if (
        /^(access_token|refresh_token|authorization|client_secret|app_secret|credentials|sponsor_id|__proto__|constructor|prototype)$/i.test(
          k,
        )
      )
        throw new Error(`Forbidden field: ${k}`);
      safe(v, depth + 1);
    }
}
function validate(name: keyof typeof validators, payload: Row) {
  safe(payload);
  const validator = validators[name];
  if (!validator(pinterestSchemaPayload(payload)))
    throw new Error(
      "Invalid Pinterest " +
        name +
        ": " +
        JSON.stringify(
          validator.errors?.map((e) => ({
            path: e.instancePath,
            rule: e.keyword,
            message: e.message,
          })),
        ).slice(0, 1200),
    );
}
function budget(a: Row): { amount: number; type: "DAILY" | "LIFETIME" } {
  if ((a.dailyBudget !== undefined) === (a.lifetimeBudget !== undefined))
    throw new Error("Provide exactly one of dailyBudget or lifetimeBudget.");
  return {
    amount: toMicroCurrency(a.dailyBudget ?? a.lifetimeBudget),
    type: a.dailyBudget !== undefined ? "DAILY" : "LIFETIME",
  };
}
/** Preserve Pinterest's per-item failures, including failures returned with HTTP 200. */
export function pinterestMutationResult(result: Row, async = false) {
  const rows = Array.isArray(result.items) ? result.items : [];
  // Ads return a single Exception object; other batch endpoints return arrays.
  const hasFailure = (value: unknown) => Array.isArray(value)
    ? value.length > 0
    : value != null && typeof value === "object"
      ? Object.keys(value).length > 0
      : Boolean(value);
  const failed = rows.filter(
    (r: Row) =>
      hasFailure(r.errors) ||
      hasFailure(r.exceptions) ||
      r.error ||
      r.status === "FAILURE",
  );
  const errors = Boolean(
    hasFailure(result.errors) ||
      hasFailure(result.exceptions) ||
      result.error ||
      ["FAILED", "FAILURE"].includes(result.status) ||
      failed.length,
  );
  return {
    applied: errors ? false : !async,
    outcome: errors
      ? failed.length && failed.length < rows.length
        ? "partial"
        : "rejected"
      : async
        ? "accepted"
        : "applied",
    processing: async
      ? "accepted; poll the batch ID for per-item completion"
      : undefined,
    result,
  };
}
export function registerPinterestWrites(
  c: Collector,
  config: PinterestConfig,
  readOnly = false,
): void {
  const api = new PinterestClient(config);
  registerPinterestVideoUploads(c, config, readOnly);
  if (readOnly) {
    c.tool(
      "pinterest_get_write_schema",
      "Read the official Pinterest v5 native request schema and Sandbox limitations before composing a write.",
      { request: z.enum(schemas.requests as [string, ...string[]]) },
      async (a) => {
        if (!schemas.requests.includes(a.request))
          return out({ error: "Unknown request schema" }, true);
        const selected: Row = {};
        const definitions = schemas.components.schemas as Row;
        const add = (name: string) => {
          if (selected[name]) return;
          selected[name] = definitions[name];
          const walk = (v: unknown): void => {
            if (Array.isArray(v)) v.forEach(walk);
            else if (v && typeof v === "object") {
              const r = v as Row;
              if (r.$ref) add(r.$ref.split("/").at(-1));
              Object.values(v).forEach(walk);
            }
          };
          walk(selected[name]);
        };
        add(a.request);
        return out({
          version: schemas.version,
          source: schemas.source,
          request: a.request,
          schema: {
            $ref: `#/components/schemas/${a.request}`,
            components: { schemas: selected },
          },
          notes: [
            "Sandbox uses separate tokens and entities.",
            "Ad-only Pin creation accepts is_removable:true (documented in the official creation guide); board_id is then optional. The pinned OpenAPI omits this field.",
            "Sandbox cannot create video Pins or shopping ads.",
            "Standard access alone does not grant restricted video_url access.",
            "Native monetary fields are micro units of the selected account currency.",
          ],
        }, false, false);
      },
    );
    return;
  }
  type Plan = {
    path: string;
    method: "POST" | "PATCH";
    payload: Row;
    schema: keyof typeof validators;
    batch?: boolean;
    async?: boolean;
    scope?: () => Promise<unknown>;
  };
  function register(
    name: string,
    description: string,
    shape: ToolShape,
    build: (a: Row) => Plan,
  ) {
    const schema = z
      .object({
        adAccountId: id.describe(
          "Selected Pinterest advertiser account. All requests use this account context.",
        ),
        ...shape,
        confirm,
      })
      .strict();
    c.tool(
      name,
      description +
        " Preview by default. No automatic mutation retry. Native API eligibility and scopes still apply.",
      schema.shape,
      async (raw) => {
        try {
          const a = schema.parse(raw);
          // The account allowlist applies to previews too, before any network call.
          api.assertAllowedRequest(adPath(a, ""));
          const p = build(a);
          if (p.schema === "CampaignUpdateRequest")
            p.payload.ad_account_id = a.adAccountId;
          validate(p.schema, p.payload);
          const kind = p.schema.startsWith("Campaign") ? "campaign" : p.schema.startsWith("AdGroup") ? "adgroup" : p.schema.startsWith("AdCreate") || p.schema.startsWith("AdUpdate") ? "ad" : undefined;
          if (kind) validatePinterestSettings(kind, p.payload, p.method === "POST");
          if (
            p.payload.ad_account_id !== undefined &&
            p.payload.ad_account_id !== a.adAccountId
          )
            throw new Error(
              "Payload account differs from the selected advertiser.",
            );
          if (
            config.environment === "sandbox" &&
            ((p.schema === "PinCreate" &&
              String(p.payload.media_source?.source_type).includes("video")) ||
              (p.schema === "AdCreateRequest" &&
                [
                  "SHOPPING",
                  "COLLECTION",
                  "REGULAR_COLLECTION",
                  "DYNAMIC_COLLECTION",
                ].includes(p.payload.creative_type)))
          )
            throw new Error(
              "This video Pin or shopping ad operation is not supported in Pinterest Sandbox.",
            );
          if (!a.confirm)
            return out({
              applied: false,
              action: name,
              environment: config.environment ?? "production",
              adAccountId: a.adAccountId,
              method: p.method,
              path: p.path,
              payload: p.payload,
              validation: { local: true, pinterest: false },
            });
          // Verifies account access and refreshes an expired access token before a mutation.
          const advertiser = (await api.getAdAccount(a.adAccountId)) as Row;
          if (
            config.environment === "sandbox" &&
            !p.path.startsWith("/ad_accounts/")
          ) {
            const owner = (await api.getResource("/user_account", {})) as Row;
            if (
              !advertiser.owner?.id ||
              String(advertiser.owner.id) !== String(owner.id)
            )
              throw new Error(
                "Sandbox user assets require an advertiser owned by the token owner; Business Access is unavailable.",
              );
          }
          await p.scope?.();
          if (kind && p.method === "PATCH") {
            const current = await api.getResource(p.path + "/" + p.payload.id, {}) as Row;
            const merged = { ...current, ...p.payload };
            validatePinterestSettings(kind, merged, true);
            if (kind === "adgroup" && current.campaign_id) {
              const parent = await api.getResource(adPath(a, "campaigns") + "/" + current.campaign_id, {}) as Row;
              validatePinterestGroupBudget(merged, parent, false);
              validatePinterestPerformanceSettings('adgroup', p.payload, parent, false);
            }
          }
          const result = (await api.mutate(
            p.path,
            p.method,
            p.batch ? [p.payload] : p.payload,
          )) as Row;
          const outcome = pinterestMutationResult(result, p.async);
          if (!["partial", "rejected"].includes(outcome.outcome)) {
            const expected = p.async
              ? Boolean(result.batch_id)
              : p.batch || p.schema.startsWith("ProductGroupPromotions")
                ? Boolean(
                    result.items?.length &&
                      result.items.every((item: Row) => item.data),
                  )
                : Boolean(result.id || result.media_id);
            if (!expected)
              return out({ action: name, applied: false, outcome: "unknown", retrySafe: false,
                error: "Pinterest mutation outcome unknown: success response has no expected entity or batch ID. Read the account before retrying.",
                result,
              }, true);
          }
          let verification: Row | undefined;
          if ((kind || name === "pinterest_create_collection_ad") && outcome.applied) {
            const entityId = result.items?.[0]?.data?.id;
            try {
              if (!entityId) throw new Error("Missing acknowledged ID");
              let actual = await api.getResource(p.path + "/" + entityId, {}) as Row;
              if (kind === "adgroup" && (actual.budget_type === "CBO_ADGROUP" || (a as Row).performancePlusUnderPausedCampaign === true) && actual.campaign_id) {
                const parent = await api.getResource(adPath(a, "campaigns") + "/" + actual.campaign_id, {}) as Row;
                if ((a as Row).performancePlusUnderPausedCampaign === true && (parent.is_performance_plus !== true || parent.status !== 'PAUSED')) throw new Error('Performance+ parent campaign is no longer paused.');
                actual = pinterestEffectiveGroup(actual, parent);
              }
              const compare = (expected: any, found: any, path = ""): string[] => {
                if (expected === found || typeof expected === "number" && typeof found === "string" && found.trim() !== "" && expected === Number(found)) return [];
                if (!expected || typeof expected !== "object") return [path];
                if (!found || typeof found !== "object" || Array.isArray(expected) !== Array.isArray(found) || Array.isArray(expected) && expected.length !== found.length) return [path];
                return Object.entries(expected).flatMap(([key, value]) => compare(value, found[key], path + "/" + key));
              };
              const expected: Row = { ...(name === "pinterest_create_collection_ad" ? p.payload.product_group_promotion[0] : p.payload), id: String(entityId) };
              // Advertiser ownership is enforced by the account-scoped endpoint.
              delete expected.ad_account_id;
              const differences = compare(expected, actual);
              verification = { confirmed: differences.length === 0, method: "exact_account_scoped_readback", id: String(entityId), differences };
            } catch {
              verification = { confirmed: false, id: entityId, reason: "Readback unavailable. Keep this receipt and reconcile; do not recreate." };
            }
          }
          return out(
            {
              action: name,
              environment: config.environment ?? "production",
              ...outcome,
              ...(verification ? { verification } : {}),
            },
            ["partial", "rejected"].includes(outcome.outcome),
          );
        } catch (e) {
          const message = (e as Error).message;
          const trial = /Apps with Trial access may not create Pins/.test(message);
          const missingScopes = /Missing\s*\[[^\]]*['"][a-z_]+:(?:read|write)(?:_secret)?['"]/i.test(message);
          const restricted = trial ||
            /restricted feature|not available to all merchants|reviewing your account/.test(
              message,
            );
          return out(
            {
              applied: false,
              error: message,
              outcome: failureOutcome(message),
              retrySafe: false,
              ...(restricted || missingScopes
                ? {
                    humanActionRequired: true,
                    nextAction: missingScopes
                      ? "Authorize the connected Pinterest application through OAuth with the missing write scopes. A read-only quickstart token cannot create Pins or ads, even for a Standard application. Keep completed objects and retry only the rejected steps after authorization."
                      : trial
                      ? "Pinterest must approve Standard access for the connected OAuth application before production Pins can be created. Reconnecting the same Trial app does not change its access tier. Do not retry blindly."
                      : "Pinterest must enable this feature or complete merchant review. Standard API access and OAuth scopes alone do not grant this entitlement; do not retry blindly.",
                  }
                : {}),
            },
            true,
          );
        }
      },
    );
  }
  const adPath = (a: Row, entity: string) =>
    `/ad_accounts/${a.adAccountId}/${entity}`;
  const owned = async (a: Row, entity: string, objectId: string) => {
    id.parse(objectId);
    return api.getResource(`${adPath(a, entity)}/${objectId}`, {});
  };
  const userPath = (a: Row, path: string) =>
    `${path}?ad_account_id=${a.adAccountId}`;
  const preview = (name: string, a: Row, path: string, payload: Row) =>
    out({ applied: false, action: name, environment: config.environment ?? "production", adAccountId: a.adAccountId, method: "POST", path, payload, validation: { local: true, pinterest: false } });
  const failed = (message: string, posted: boolean) =>
    out({ applied: false, error: message, outcome: failureOutcome(message, posted), retrySafe: false }, true);

  // Conversion tags, customer lists, audiences and keywords are not in the pinned
  // write schemas: their fields follow the official v5 reference and are checked here.
  function registerKeywordAndAudienceWrites() {
    const accountId = id.describe("Selected Pinterest advertiser account that will own it.");
    const tagShape = {
      adAccountId: accountId,
      name: z.string().trim().min(1).max(255).describe("Exact tag name, for example the website it measures."),
      enhancedMatch: z.boolean().prefault(false).describe("Automatic enhanced match: true lets the tag read emails on the page and send them hashed. Off unless explicitly wanted."),
      confirm,
    };
    c.tool(
      "pinterest_create_conversion_tag",
      "Create a Pinterest conversion tag (Pinterest Tag) in the selected advertiser account, to measure website conversions. Returns its tag ID, " +
        "the public ID the site loads. One tag per website is enough: read pinterest_get_conversion_setup first and reuse an existing one. " +
        "Installs no website code and sends no event. Preview by default. No automatic mutation retry.",
      tagShape,
      async (raw) => {
        let posted = false;
        try {
          const a = z.object(tagShape).strict().parse(raw);
          api.assertAllowedRequest(adPath(a, ""));
          const path = adPath(a, "conversion_tags");
          const payload = { name: a.name, aem_enabled: a.enhancedMatch, aem_fnln_enabled: false, aem_ph_enabled: false, aem_ge_enabled: false, aem_db_enabled: false, aem_loc_enabled: false, aem_external_id_enabled: false };
          if (!a.confirm) return preview("pinterest_create_conversion_tag", a, path, payload);
          if (config.environment === "sandbox") throw new Error("Pinterest Sandbox does not support conversion tags.");
          await api.getAdAccount(a.adAccountId);
          posted = true;
          const result = (await api.mutate(path, "POST", payload)) as Row;
          if (!result.id) {
            return out({ action: "pinterest_create_conversion_tag", applied: false, outcome: "unknown", retrySafe: false, error: "Pinterest answered without a tag ID. Read the account's conversion tags before retrying.", result }, true);
          }
          let verification: Row;
          try {
            const tag = (await api.getResource(`${path}/${result.id}`, {})) as Row;
            verification = { confirmed: String(tag.id) === String(result.id) && tag.name === a.name && (tag.ad_account_id === undefined || String(tag.ad_account_id) === a.adAccountId), status: tag.status };
          } catch {
            verification = { confirmed: false, reason: "Readback unavailable. Keep this tag ID; do not recreate it." };
          }
          return out({ action: "pinterest_create_conversion_tag", applied: true, tagId: String(result.id), status: result.status, enhancedMatchStatus: result.enhanced_match_status, verification });
        } catch (e) {
          return failed((e as Error).message, posted);
        }
      },
    );

    const audienceWrite = (
      name: string,
      description: string,
      shape: ToolShape,
      build: (a: Row) => { entity: "customer_lists" | "audiences"; payload: Row; preview: Row; scope?: () => Promise<unknown>; expect: (row: Row) => boolean },
    ) => {
      const schema = z.object({ adAccountId: accountId, ...shape, confirm }).strict();
      c.tool(name, description + " Preview by default. No automatic mutation retry.", schema.shape, async (raw) => {
        let posted = false;
        try {
          const a = schema.parse(raw);
          api.assertAllowedRequest(adPath(a, ""));
          const p = build(a);
          safe(p.payload);
          const path = adPath(a, p.entity);
          if (!a.confirm) return preview(name, a, path, p.preview);
          await api.getAdAccount(a.adAccountId);
          await p.scope?.();
          posted = true;
          const result = (await api.mutate(path, "POST", p.payload)) as Row;
          if (!result.id) {
            return out({ action: name, applied: false, outcome: "unknown", retrySafe: false, error: "Pinterest answered without an ID. Read the account audiences before retrying.", result }, true);
          }
          let verification: Row;
          try {
            const row = (await api.getResource(`${path}/${result.id}`, {})) as Row;
            verification = { confirmed: String(row.id) === String(result.id) && p.expect(row) && (row.ad_account_id === undefined || String(row.ad_account_id) === a.adAccountId), status: row.status, size: row.size ?? null };
          } catch {
            verification = { confirmed: false, reason: "Readback unavailable. Keep this ID; do not recreate it." };
          }
          return out({ action: name, applied: true, id: String(result.id), status: result.status, result, verification });
        } catch (e) {
          return failed((e as Error).message, posted);
        }
      });
    };
    const listName = z.string().trim().min(1).max(255).describe("Exact name.");
    audienceWrite(
      "pinterest_create_customer_list",
      "Create a Pinterest customer list in the selected account from emails and phone numbers (hashed by the server) or their digests, then turn " +
        "it into a targetable audience with pinterest_create_audience (CUSTOMER_LIST). Pinterest matches it to Pinterest accounts and needs at least 100 of them to target.",
      { name: listName, members: customerMembers },
      (a) => {
        const people = toDigests(a.members);
        // records takes one identifier type; phones need the multi-field rows.
        const payload = people.some((m) => m.phoneSha256)
          ? { name: a.name, records_v2: people.map((m) => ({ ...(m.emailSha256 ? { email: m.emailSha256 } : {}), ...(m.phoneSha256 ? { hashed_phone_number: m.phoneSha256 } : {}) })) }
          : { name: a.name, records: people.map((m) => m.emailSha256).join(","), list_type: "EMAIL" };
        return { entity: "customer_lists", payload, preview: { name: a.name, format: "records_v2" in payload ? "records_v2" : "records EMAIL", ...memberCounts(people) }, expect: (row) => row.name === a.name };
      },
    );
    audienceWrite(
      "pinterest_create_audience",
      "Create a Pinterest audience in the selected account: CUSTOMER_LIST from a customer list, VISITOR from the account's Pinterest Tag events, " +
        "ENGAGEMENT from people who engaged with its Pins, or ACTALIKE from seed audiences. Pinterest builds it within 48 to 72 hours and targets it " +
        "once READY (100 people at least). Include it in targeting_spec.AUDIENCE_INCLUDE or exclude it in AUDIENCE_EXCLUDE of an ad group.",
      {
        name: listName,
        audienceType: z.enum(["CUSTOMER_LIST", "VISITOR", "ENGAGEMENT", "ACTALIKE"]).describe("Native audience_type. PERSONA audiences are made by Pinterest only."),
        rule: z
          .record(z.string(), z.unknown())
          .describe('Native rule. CUSTOMER_LIST {"customer_list_id"}; VISITOR {"visitor_source_id":"<tag ID>","retention_days":30,"event":"pagevisit"}; ENGAGEMENT {"engagement_type":"click","lookback_window":30}; ACTALIKE {"seed_id":["<audience ID>"],"country":"US","percentage":5}.'),
        description: z.string().trim().max(500).optional().describe("Optional audience description."),
      },
      (a) => {
        const rule = a.rule as Row;
        const ids = (value: unknown) => [value].flat().filter((v) => v !== undefined && v !== null).map(String);
        const numeric = (values: string[]) => values.length > 0 && values.every((v) => /^\d+$/.test(v));
        const tags = ids(rule.visitor_source_id), seeds = ids(rule.seed_id);
        if (a.audienceType === "CUSTOMER_LIST" && !numeric(ids(rule.customer_list_id))) throw new Error("A CUSTOMER_LIST audience needs rule.customer_list_id from pinterest_create_customer_list.");
        if (a.audienceType === "VISITOR" && !numeric(tags)) throw new Error("A VISITOR audience needs rule.visitor_source_id: the Pinterest Tag (conversion tag) ID of this account.");
        // Pinterest refuses a list of tag IDs, and retention_days on engagement audiences (lookback_window instead).
        if (a.audienceType === "VISITOR" && typeof rule.visitor_source_id !== "string") throw new Error("Pinterest takes rule.visitor_source_id as one tag ID string, not a list.");
        if (a.audienceType === "ENGAGEMENT" && rule.retention_days !== undefined) throw new Error("Engagement audiences use rule.lookback_window; Pinterest refuses retention_days for them.");
        if (a.audienceType === "ACTALIKE" && (!numeric(seeds) || !/^[A-Z]{2}$/.test(String(rule.country ?? "")) || !(Number(rule.percentage) >= 1 && Number(rule.percentage) <= 10))) {
          throw new Error("An ACTALIKE audience needs rule.seed_id (audiences of this account), rule.country and rule.percentage from 1 to 10.");
        }
        if (a.audienceType === "ENGAGEMENT" && !Object.keys(rule).length) throw new Error("An ENGAGEMENT audience needs its native rule.");
        if (rule.retention_days !== undefined && !(Number.isInteger(Number(rule.retention_days)) && Number(rule.retention_days) >= 1 && Number(rule.retention_days) <= 540)) throw new Error("retention_days ranges from 1 to 540.");
        const payload = { ad_account_id: a.adAccountId, name: a.name, audience_type: a.audienceType, rule, ...(a.description ? { description: a.description } : {}) };
        return {
          entity: "audiences",
          payload,
          preview: payload,
          // Every source must belong to the selected account.
          scope: async () => {
            if (a.audienceType === "CUSTOMER_LIST") await owned(a, "customer_lists", String(rule.customer_list_id));
            if (a.audienceType === "VISITOR") for (const tag of tags) await owned(a, "conversion_tags", tag);
            if (a.audienceType === "ACTALIKE") for (const seed of seeds) await owned(a, "audiences", seed);
          },
          expect: (row) => row.name === a.name && row.audience_type === a.audienceType,
        };
      },
    );

    // Keyword targeting (POST /ad_accounts/{id}/keywords). Pinterest accepts every match type on an
    // ad group, and only the _NEGATIVE ones on a campaign or the advertiser. The answer lists the
    // created keywords and per-item errors, both with HTTP 200.
    const keywordSchema = z
      .object({
        adAccountId: id.describe("Selected Pinterest advertiser account. All requests use this account context."),
        level: z.enum(["ad_group", "campaign", "ad_account"]).describe("Keyword parent. Campaign and advertiser keywords can only exclude (EXACT_NEGATIVE, PHRASE_NEGATIVE)."),
        adGroupId: id.optional().describe("Parent ad group when level is ad_group."),
        campaignId: id.optional().describe("Parent campaign when level is campaign."),
        keywords: z
          .array(
            z
              .object({
                value: z.string().trim().min(1).max(120).describe("Keyword text, 120 characters max."),
                matchType: z.enum(["BROAD", "PHRASE", "EXACT", "EXACT_NEGATIVE", "PHRASE_NEGATIVE"]).describe("Native match type."),
              })
              .strict(),
          )
          .min(1)
          .max(200),
        confirm,
      })
      .strict();
    c.tool(
      "pinterest_create_keywords",
      "Add targeting keywords to an ad group (any match type), or negative keywords to a campaign or the advertiser. Preview by default. " +
        "No automatic mutation retry. Native API eligibility and scopes still apply.",
      keywordSchema.shape,
      async (raw) => {
        let posted = false;
        try {
          const a = keywordSchema.parse(raw);
          api.assertAllowedRequest(adPath(a, ""));
          const parentId = a.level === "ad_group" ? a.adGroupId : a.level === "campaign" ? a.campaignId : a.adAccountId;
          if (!parentId || (a.level !== "ad_group" && a.adGroupId) || (a.level !== "campaign" && a.campaignId)) {
            throw new Error("Give exactly the parent ID of the chosen level: adGroupId for ad_group, campaignId for campaign, none for ad_account.");
          }
          if (a.level !== "ad_group" && a.keywords.some((k) => !k.matchType.endsWith("_NEGATIVE"))) {
            throw new Error("Campaign and advertiser keywords can only exclude: use EXACT_NEGATIVE or PHRASE_NEGATIVE, or add them to an ad group.");
          }
          const seen = new Set(a.keywords.map((k) => `${k.matchType}\u0000${k.value.toLowerCase()}`));
          if (seen.size !== a.keywords.length) throw new Error("Each keyword and match type may appear only once.");
          const path = adPath(a, "keywords");
          const payload = { parent_id: parentId, keywords: a.keywords.map((k) => ({ value: k.value, match_type: k.matchType })) };
          if (!a.confirm) return preview("pinterest_create_keywords", a, path, payload);
          await api.getAdAccount(a.adAccountId);
          if (a.level === "ad_group") await owned(a, "ad_groups", parentId);
          if (a.level === "campaign") await owned(a, "campaigns", parentId);
          posted = true;
          const result = (await api.mutate(path, "POST", payload)) as Row;
          const created = Array.isArray(result.keywords) ? (result.keywords as Row[]) : [];
          const errors = Array.isArray(result.errors) ? (result.errors as Row[]) : [];
          if (!created.length && !errors.length) {
            return out({ action: "pinterest_create_keywords", applied: false, outcome: "unknown", retrySafe: false, error: "Pinterest keyword outcome unknown: no keyword and no error returned. Read the parent's keywords before retrying.", result }, true);
          }
          if (errors.length) return out({ action: "pinterest_create_keywords", applied: created.length ? "partial" : false, outcome: created.length ? "partial" : "rejected", retrySafe: false, result }, true);
          // Exact readback through the parent's own keyword list.
          let verification: Row;
          try {
            const found: Row[] = [];
            let bookmark: string | undefined;
            for (let page = 0; page < 10; page++) {
              const listed = (await api.getResource(path, { ...(a.level === "ad_group" ? { ad_group_id: parentId } : a.level === "campaign" ? { campaign_id: parentId } : {}), page_size: 250, ...(bookmark ? { bookmark } : {}) })) as Row;
              found.push(...(Array.isArray(listed.items) ? listed.items : []));
              if (typeof listed.bookmark !== "string" || !listed.bookmark) break;
              bookmark = listed.bookmark;
            }
            const differences = payload.keywords
              .filter((k) => !found.some((f) => String(f.parent_id) === parentId && f.value === k.value && f.match_type === k.match_type && f.archived !== true && created.some((n) => String(n.id) === String(f.id))))
              .map((k) => `${k.match_type}:${k.value}`);
            verification = { confirmed: differences.length === 0 && created.length === payload.keywords.length, method: "exact_parent_keyword_list", ids: created.map((k) => String(k.id)), differences };
          } catch {
            verification = { confirmed: false, ids: created.map((k) => String(k.id)), reason: "Readback unavailable. Keep this receipt; do not add the keywords again." };
          }
          return out({ action: "pinterest_create_keywords", environment: config.environment ?? "production", applied: true, outcome: "applied", result, verification });
        } catch (e) {
          return failed((e as Error).message, posted);
        }
      },
    );
  }
  register(
    "pinterest_create_campaign",
    "Create a PAUSED campaign. Monetary convenience fields use the account currency. Campaign Budget Optimization defaults to true; non-CBO eligibility is account-specific.",
    {
      name: z.string().min(1).describe("Campaign name."),
      objective: z
        // VIDEO_VIEW and WEB_SESSIONS are deprecated and absent from the v5 schema; VIDEO_COMPLETION replaces the former.
        .enum([
          "AWARENESS",
          "CONSIDERATION",
          "VIDEO_COMPLETION",
          "SALES",
          "LEADS",
          "WEB_CONVERSION",
          "CATALOG_SALES",
          "APP_INSTALL",
          "CTV_CONSIDERATION",
        ])
        .describe(
          "Pinterest campaign objective, subject to account eligibility.",
        ),
      dailyBudget: amount
        .optional()
        .describe(
          "Daily campaign budget in major account currency units; excludes lifetimeBudget.",
        ),
      lifetimeBudget: amount
        .optional()
        .describe(
          "Lifetime campaign budget in major account currency units; excludes dailyBudget.",
        ),
      configuration: native.optional(),
    },
    (a) => {
      const payload: Row = {
        is_campaign_budget_optimization: true,
        ...a.configuration,
        ad_account_id: a.adAccountId,
        name: a.name,
        objective_type: a.objective,
        status: "PAUSED",
      };
      if (a.dailyBudget !== undefined || a.lifetimeBudget !== undefined) {
        const b = budget(a);
        payload[b.type === "DAILY" ? "daily_spend_cap" : "lifetime_spend_cap"] =
          b.amount;
      }
      const hasBudget =
        Number(payload.daily_spend_cap) > 0 ||
        Number(payload.lifetime_spend_cap) > 0;
      if (payload.is_campaign_budget_optimization && !hasBudget)
        throw new Error(
          "A campaign-level daily or lifetime budget is required for CBO.",
        );
      if (!payload.is_campaign_budget_optimization && hasBudget)
        throw new Error(
          "Non-CBO campaigns use ad group budgets; omit campaign spend caps.",
        );
      return {
        path: adPath(a, "campaigns"),
        method: "POST",
        schema: "CampaignCreateRequest",
        batch: true,
        payload,
      };
    },
  );
  for (const [entity, param, request] of [
    ["campaigns", "campaignId", "CampaignUpdateRequest"],
    ["ad_groups", "adGroupId", "AdGroupUpdateRequest"],
    ["ads", "adId", "AdUpdateRequest"],
  ] as const) {
    const singular =
      entity === "campaigns"
        ? "campaign"
        : entity === "ad_groups"
          ? "adgroup"
          : "ad";
    register(
      `pinterest_update_${singular}_status`,
      "Update the status of an existing " + singular + ".",
      { [param]: id, status },
      (a) => ({
        path: adPath(a, entity),
        method: "PATCH",
        schema: request,
        batch: true,
        payload: { id: a[param], status: a.status },
        scope: () => owned(a, entity, a[param]),
      }),
    );
  }
  for (const [entity, param, request] of [
    ["campaigns", "campaignId", "CampaignUpdateRequest"],
    ["ad_groups", "adGroupId", "AdGroupUpdateRequest"],
  ] as const) {
    const singular = entity === "campaigns" ? "campaign" : "adgroup";
    register(
      `pinterest_update_${singular}_budget`,
      `Set exactly one daily or lifetime ${singular === "adgroup" ? "ad group" : singular} budget in major account currency units.`,
      {
        [param]: id,
        dailyBudget: amount
          .optional()
          .describe(
            "Daily amount in major account currency units; excludes lifetimeBudget.",
          ),
        lifetimeBudget: amount
          .optional()
          .describe(
            "Lifetime amount in major account currency units; excludes dailyBudget.",
          ),
      },
      (a) => {
        const b = budget(a);
        const fields =
          entity === "campaigns"
            ? {
                [b.type === "DAILY" ? "daily_spend_cap" : "lifetime_spend_cap"]: b.amount,
                [b.type === "DAILY" ? "lifetime_spend_cap" : "daily_spend_cap"]: 0,
              }
            : { budget_in_micro_currency: b.amount, budget_type: b.type };
        return {
          path: adPath(a, entity),
          method: "PATCH",
          schema: request,
          batch: true,
          payload: { id: a[param], ...fields },
          scope: async () => {
            const current = (await owned(a, entity, a[param])) as Row;
            if (entity === "ad_groups" && current.campaign_id) {
              const parent = (await owned(
                a,
                "campaigns",
                current.campaign_id,
              )) as Row;
              if (parent.is_campaign_budget_optimization)
                throw new Error(
                  "Campaign Budget Optimization owns this budget. Update the campaign budget instead.",
                );
            }
          },
        };
      },
    );
  }
  for (const [entity, param, request, tool] of [
    [
      "campaigns",
      "campaignId",
      "CampaignUpdateRequest",
      "pinterest_update_campaign_configuration",
    ],
    [
      "ad_groups",
      "adGroupId",
      "AdGroupUpdateRequest",
      "pinterest_update_adgroup_configuration",
    ],
    ["ads", "adId", "AdUpdateRequest", "pinterest_update_ad"],
  ] as const) {
    register(
      tool,
      `Update native ${entity === "campaigns" ? "campaign" : entity === "ad_groups" ? "ad group" : "ad"} settings. Read the existing entity first; nested specifications may replace existing values.`,
      { [param]: id, configuration: native },
      (a) => {
        if (!Object.keys(a.configuration).length)
          throw new Error("Supply at least one change.");
        if (a.configuration.campaign_id || a.configuration.ad_group_id)
          throw new Error("Moving entities between parents is not supported.");
        return {
          path: adPath(a, entity),
          method: "PATCH",
          schema: request,
          batch: true,
          payload: { ...a.configuration, id: a[param] },
          scope: () => owned(a, entity, a[param]),
        };
      },
    );
  }
  for (const [entity, param, request, tool, label] of [
    ["campaigns", "campaignId", "CampaignUpdateRequest", "pinterest_rename_campaign", "campaign"],
    ["ad_groups", "adGroupId", "AdGroupUpdateRequest", "pinterest_rename_adgroup", "ad group"],
    ["ads", "adId", "AdUpdateRequest", "pinterest_rename_ad", "ad"],
  ] as const) {
    register(
      tool,
      `Rename one ${label}. The name is the only thing that changes.`,
      { [param]: id, name: z.string().trim().min(1).max(255).describe(`New ${label} name, up to 255 characters.`) },
      (a) => ({
        path: adPath(a, entity),
        method: "PATCH",
        schema: request,
        batch: true,
        payload: { id: a[param], name: a.name },
        scope: () => owned(a, entity, a[param]),
      }),
    );
  }
  register(
    "pinterest_create_adgroup",
    "Create a PAUSED ad group with explicit native bidding, targeting, budget and schedule. Performance+ requires explicit performancePlusUnderPausedCampaign consent: its group is ACTIVE while the parent campaign must remain PAUSED.",
    { campaignId: id, configuration: native, performancePlusUnderPausedCampaign: z.boolean().optional().describe('Explicitly approve an ACTIVE Performance+ group under a PAUSED campaign. Pinterest rejects PAUSED Performance+ groups (4073). Never enables the campaign or ads; omitted by default.') },
    (a) => {
      if (a.performancePlusUnderPausedCampaign === true && a.configuration.status !== undefined) throw new Error('Omit configuration.status when approving the Performance+ exception: the group will be ACTIVE under a PAUSED campaign.');
      return {
        path: adPath(a, "ad_groups"),
        method: "POST",
        schema: "AdGroupCreateRequest",
        batch: true,
        payload: {
          ...a.configuration,
          campaign_id: a.campaignId,
          status: a.performancePlusUnderPausedCampaign === true ? "ACTIVE" : "PAUSED",
        },
        scope: async () => {
          const parent = (await owned(a, "campaigns", a.campaignId)) as Row;
          validatePinterestGroupBudget(a.configuration, parent, true);
          if (a.performancePlusUnderPausedCampaign === true) {
            if (parent.is_performance_plus !== true || parent.status !== 'PAUSED') throw new Error('The approved Performance+ exception requires an existing PAUSED Performance+ campaign. No group was created.');
          } else if (parent.is_performance_plus === true) throw new Error('Pinterest rejects PAUSED Performance+ groups (4073). Explicit approval of performancePlusUnderPausedCampaign is required; the campaign and ads remain PAUSED.');
        },
      };
    },
  );
  register(
    "pinterest_create_ad",
    "Create a PAUSED ad from an accessible Pin. Native specification supports Pinterest creative formats subject to eligibility.",
    { adGroupId: id, pinId: id, configuration: native },
    (a) => ({
      path: adPath(a, "ads"),
      method: "POST",
      schema: "AdCreateRequest",
      batch: true,
      payload: {
        ...a.configuration,
        ad_group_id: a.adGroupId,
        pin_id: a.pinId,
        status: "PAUSED",
      },
      scope: async () => {
        const group = await owned(a, "ad_groups", a.adGroupId) as Row;
        if (group.campaign_id) validatePinterestPerformanceSettings('ad', a.configuration, await owned(a, "campaigns", group.campaign_id) as Row);
        const readPin = async () => (await api.getResource(`/pins/${a.pinId}`, { ad_account_id: a.adAccountId })) as Row;
        // A new video Pin has no duration until Pinterest has transcoded it, and an ad
        // on it is refused until then. Wait before the single POST; nothing is sent twice.
        let pin = await readPin();
        for (let i = 0; i < PIN_TRANSCODE_POLLS && pin.media?.media_type === "video" && pin.media.duration == null; i++) {
          await new Promise((resolve) => setTimeout(resolve, pinTranscodeWait.ms));
          pin = await readPin();
        }
      },
    }),
  );
  registerKeywordAndAudienceWrites();
  for (const creating of [true, false]) {
    register(
      creating
        ? "pinterest_create_product_group_promotion"
        : "pinterest_update_product_group_promotion",
      creating
        ? "Create a PAUSED shopping or collections promotion from a catalog product group. Unavailable in Sandbox."
        : "Update a catalog product group promotion. Unavailable in Sandbox.",
      {
        adGroupId: id,
        ...(creating ? { productGroupId: id } : { promotionId: id }),
        configuration: native,
      },
      (a) => {
        if (config.environment === "sandbox")
          throw new Error(
            "Shopping ads and product group promotions are not supported in Pinterest Sandbox.",
          );
        const promotion = {
          ...a.configuration,
          ad_group_id: a.adGroupId,
          ...(creating
            ? { catalog_product_group_id: a.productGroupId, status: "PAUSED" }
            : { id: a.promotionId }),
        };
        return {
          path: adPath(a, "product_group_promotions"),
          method: creating ? "POST" : "PATCH",
          schema: creating
            ? "ProductGroupPromotionsCreate"
            : "ProductGroupPromotionsUpdateWithRequiredBody",
          payload: {
            ad_group_id: a.adGroupId,
            product_group_promotion: [promotion],
          },
          scope: async () => {
            await owned(a, "ad_groups", a.adGroupId);
            if (creating)
              await api.getResource(
                "/catalogs/product_groups/" + a.productGroupId,
                { ad_account_id: a.adAccountId },
              );
            else {
              const current = (await owned(
                a,
                "product_group_promotions",
                a.promotionId,
              )) as Row;
              if (current.ad_group_id !== a.adGroupId)
                throw new Error("Promotion belongs to a different ad group.");
            }
          },
        };
      },
    );
  }
  register(
    "pinterest_create_collection_ad",
    "Create a PAUSED collection with an explicitly selected image/video hero Pin and an accessible catalog product group. Does not create catalog-only/DPA ads. Standard account eligibility is required; unavailable in Sandbox.",
    { adGroupId: id, productGroupId: id, heroPinId: id, configuration: native },
    (a) => {
      if (config.environment === "sandbox") throw new Error("Collections are not supported in Pinterest Sandbox.");
      if (a.configuration.name !== undefined) throw new Error("Pinterest collection promotions use the catalog product-group name; a custom name field is not supported.");
      const promotion = {
        ...a.configuration,
        ad_group_id: a.adGroupId,
        catalog_product_group_id: a.productGroupId,
        collections_hero_pin_id: a.heroPinId,
        creative_type: "COLLECTION",
        status: "PAUSED",
      };
      return {
        path: adPath(a, "product_group_promotions"), method: "POST", schema: "ProductGroupPromotionsCreate",
        payload: { ad_group_id: a.adGroupId, product_group_promotion: [promotion] },
        scope: async () => {
          const group = await owned(a, "ad_groups", a.adGroupId) as Row;
          if (group.campaign_id) validatePinterestPerformanceSettings('collection', a.configuration, await owned(a, "campaigns", group.campaign_id) as Row);
          await api.getResource("/catalogs/product_groups/" + a.productGroupId, { ad_account_id: a.adAccountId });
          // Pin GET does not expose is_removable in the official schema. The
          // Collection creation requires it for the hero; do not infer its absence
          // from an omitted read field. This read proves access to the exact Pin.
          await api.getResource("/pins/" + a.heroPinId, { ad_account_id: a.adAccountId });
        },
      };
    },
  );
  for (const [tool, path, request, method, param] of [
    ["pinterest_create_board", "/boards", "BoardCreate", "POST", null],
    [
      "pinterest_update_board",
      "/boards",
      "BoardWithUpdatePrivacyUpdate",
      "PATCH",
      "boardId",
    ],
    ["pinterest_create_pin", "/pins", "PinCreate", "POST", null],
    ["pinterest_update_pin", "/pins", "PinUpdate", "PATCH", "pinId"],
    ["pinterest_register_media", "/media", "MediaUploadCreate", "POST", null],
    ["pinterest_create_catalog", "/catalogs", "CatalogCreate", "POST", null],
    [
      "pinterest_create_catalog_feed",
      "/catalogs/feeds",
      "CatalogsFeedCreateRequestSchema",
      "POST",
      null,
    ],
    [
      "pinterest_update_catalog_feed",
      "/catalogs/feeds",
      "CatalogsFeedUpdateRequestSchema",
      "PATCH",
      "feedId",
    ],
    [
      "pinterest_create_product_group",
      "/catalogs/product_groups",
      "CatalogsProductGroupsCreateRequestSchema",
      "POST",
      null,
    ],
    [
      "pinterest_update_product_group",
      "/catalogs/product_groups",
      "CatalogsProductGroupsUpdateRequestSchema",
      "PATCH",
      "productGroupId",
    ],
    [
      "pinterest_batch_catalog_items",
      "/catalogs/items/batch",
      "CatalogsItemsBatchPostRequest",
      "POST",
      null,
    ],
  ] as const) {
    register(
      tool,
      tool === "pinterest_register_media"
        ? "Register media upload; returned upload_url/parameters are not confirmation that a video is uploaded or ready."
        : tool === "pinterest_batch_catalog_items"
          ? "Submit native CREATE/UPDATE/UPSERT/DELETE catalog item operations. Poll the returned batch ID before reporting completion."
          : tool === "pinterest_update_pin"
            ? "Update a Pin. Requires Pinterest restricted pin_edit entitlement in addition to pins:write; Standard alone is insufficient."
            : (method === "POST" ? "Create " : "Update ") +
              path +
              " in the selected advertiser context.",
      { ...(param ? { [param]: id } : {}), configuration: native },
      (a) => {
        const payload = { ...a.configuration };
        if (
          tool === "pinterest_create_product_group" &&
          payload.catalog_type === "RETAIL" &&
          (!payload.country || !payload.locale)
        )
          throw new Error(
            "Retail product groups require explicit country and locale.",
          );
        if (tool === "pinterest_create_board" && !payload.privacy)
          throw new Error("Choose board privacy explicitly. PUBLIC uses boards:write; SECRET additionally requires boards:write_secret, which the standard advertising OAuth flow does not request.");
        if (
          tool === "pinterest_create_pin" &&
          ((!payload.board_id && payload.is_removable !== true) || !payload.media_source)
        )
          throw new Error("Creating a Pin requires media_source and either board_id or is_removable:true for an ad-only Pin.");
        return {
          path:
            path === "/media"
              ? path
              : userPath(a, path + (param ? "/" + a[param] : "")),
          method,
          schema: request,
          payload,
          async: tool === "pinterest_batch_catalog_items",
          scope: async () => {
            if (tool === "pinterest_create_pin" && payload.media_source?.source_type === "video_id") {
              const media = await api.getResource("/media/" + id.parse(payload.media_source.media_id), {}) as Row;
              if (media.status !== "succeeded") throw new Error("Pinterest video is not ready. Read processing status before creating its Pin.");
            }
            if (param)
              await api.getResource(path + "/" + a[param], {
                ad_account_id: a.adAccountId,
              });
            if (payload.board_id)
              await api.getResource("/boards/" + id.parse(payload.board_id), {
                ad_account_id: a.adAccountId,
              });
            if (payload.feed_id)
              await api.getResource(
                "/catalogs/feeds/" + id.parse(payload.feed_id),
                { ad_account_id: a.adAccountId },
              );
            // catalog_id is sent natively; Pinterest enforces advertiser catalog permissions.
          },
        };
      },
    );
  }
}
