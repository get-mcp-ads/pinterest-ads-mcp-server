# Source synchronization

Reviewed on 2026-12-10 against getmcpads source revision `c1b22d03`. The previous review covered revision `3e1c2c8`.

## Synchronized in 2.2.0

- Keyword targeting writes (`pinterest_create_keywords`), conversion tag creation, customer lists with server-side hashing, and CUSTOMER_LIST, VISITOR, ENGAGEMENT and ACTALIKE audiences, with the rule checks Pinterest enforces.
- `pinterest_get_ad_preview`, which returns the promoted Pin ready to draw and Pinterest's preview page. The page host is returned to the client and never fetched by this server.
- Reports longer than 185 days split into consecutive jobs, merged totals with recomputed ratios, finished jobs without a file, delivering-campaign ads for AD-level reports, and 250 IDs per synchronous analytics request.
- Campaign objectives aligned with the v5 schema, LEADS read as SALES for local schema validation only, the wait for video Pin transcoding before ad creation, 4xx write answers reported as rejected, and Pinterest's status and message kept in unknown-outcome errors.
- Not needed here: the gateway's input parsing wrapper, since the MCP SDK already parses every call in this server.

## Reviewed and left out in 2.2.0

- The campaign duplication, Launcher steps and recipes, dashboard fixes and MCP Apps rendering of ad previews belong to the hosted product.

## Synchronized in 2.1.0

- Add `pinterest_rename_campaign`, `pinterest_rename_adgroup` and `pinterest_rename_ad`. Each sends only the entity ID and the new name, plus the ad account on campaigns, then reads the entity back (gateway commit `958ba80`).
- Add the native video upload flow: `pinterest_prepare_video_upload` registers the media with `POST /media`, `pinterest_upload_video` sends the bytes to the upload destination that Pinterest returns, and `pinterest_get_video_upload` reads the processing status. The gateway reads frozen Launcher files. This server reads a local file path or an HTTPS URL that passes the same checks as async report URLs. The upload receipt stays in this process's memory instead of being encrypted with a hosted signing key.
- Refuse incomplete sync analytics responses instead of dropping rows, and read targeting analytics from `MetricsResponse.data` (native part of gateway commit `858251a`).
- Rename the attribution default in `pinterest://attribution` to `defaultAttribution`, as in gateway commit `1a77582`. The former `defaults` key stays as an alias until 3.0.0.
- Filter account discovery to the accounts in `PINTEREST_AD_ACCOUNT_IDS` when it is set, as the gateway does for selected accounts. This server then also refuses any request that names an unlisted ad account. The variable is optional in 2.x and will be required in 3.0.0.

## Reviewed and left out

- Alerts and performance monitoring (`858251a`), pricing plans (`5d25e18`), partner integrations (`22c13ca`, `30df757`), client memory (`569c3a9`) and the hosted error envelope (`21a8ad7`, `69ef8a7`) belong to the hosted product.
- The rename matrix served by `get_capabilities` is a discovery meta-tool and stays hosted. The rename tools themselves are included.
- The publisher and legal identity change in `1a77582` is not applied to this repository's notices.

The public server remains self-contained. Hosted billing, workspaces, account-selection storage, creative galleries, Launcher files and frozen media, alerts, Google Sheets exports, client memory, campaign duplication, dashboards and MCP Apps UI are outside this synchronization. Existing standalone protections are retained: the SSRF guard on report downloads, the exclusion of lead records, the default redaction of business member identifiers, the account allowlist on previews and writes, and preview before every write. Customer-list identifiers are hashed in this process and never returned.

Validation uses synthetic data. No live advertising write is required by the test suite. The generated server-card.json is the source of truth for this revision's tool schemas.

Maintainer: the getmcpads team. Contact: hello@getmcpads.com.
