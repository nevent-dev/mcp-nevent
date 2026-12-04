# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed (behaviour)
Behavior changes to know before deploying:
- Browser `Origin`s outside the allowlist are rejected with `403` in production, including `/token`, `/register` and `/revoke`. MCP Inspector served from `localhost` no longer works against production; add the origin to `MCP_ALLOWED_ORIGINS` to allow it. Requests without `Origin` and `/.well-known/*` discovery metadata (CORS `*`) are unaffected.
- A request with an unknown or expired `Mcp-Session-Id` returns `404` (JSON-RPC `-32001`) instead of `400`.
- Sessions expire after 30 idle minutes (`MCP_SESSION_IDLE_TTL_MINUTES`) instead of 30 minutes after creation; a session with an open response (SSE stream, running tool call) is never reaped while it is open.
- `nevent_sending_setup` masks the sender `from` and `replyTo` addresses (and any address quoted in a warning) as `a***@domain` for bearer-passthrough sessions (nev-helpbot) and read-only OAuth clients; the domain stays whole. Admin / Owner sessions and stdio keep the full values. Fail-closed: if the session cannot be determined, the addresses are masked. New per-session flag `maskPersonalData` in the tool-call context (`src/call-context.ts`), derived in `createNeventServer` from the session policy.
- `confirmation_token` is redacted in the pino logger as well (defence in depth).
- OAuth sessions are limited to 60 write (WRITE/DELETE) tool calls per user per hour (`MCP_OAUTH_WRITES_PER_HOUR`, `0` disables).
- Tool responses are truncated at 80,000 characters (`MCP_MAX_RESPONSE_CHARS`, `0` disables); `nevent_get_template` and `nevent_get_campaign` allow 200,000.

- **Sessions expire on inactivity, and an unknown session answers 404.** OAuth sessions used to be closed 30 minutes after creation even while in use; now `lastActivity` is refreshed on every request and the TTL (`MCP_SESSION_IDLE_TTL_MINUTES`, default 30) counts idle time. A request with an unknown or expired `Mcp-Session-Id` (after a deploy or restart, too) now returns HTTP `404` with JSON-RPC error `-32001` (was `400`) so MCP clients re-initialise instead of showing a broken connector; a non-`initialize` request with no session id stays `400`. Anonymous discovery sessions follow the same rule (idle 5 minutes).
- **Origin validation and CORS.** A request with an `Origin` header that is not allowlisted gets `403`. Default allowlist: claude.ai, claude.com, chatgpt.com, chat.openai.com, the server's own origin, and localhost outside production; override with `MCP_ALLOWED_ORIGINS`. Requests without `Origin` (server-to-server) are unaffected. CORS no longer answers `*` (it reflects the allowed origin); `/.well-known/*` metadata stays open (`Access-Control-Allow-Origin: *`). `Mcp-Protocol-Version` is now an allowed request header.
- **Per-user write limit in OAuth sessions.** `MCP_OAUTH_WRITES_PER_HOUR` (default 60, `0` disables) bounds WRITE/DELETE tool calls per user and organization per hour; the error tells the model nothing ran, not to loop, and how long to wait. Read tools are never limited. The limit message of the bearer-passthrough limiter is reworded the same way.
- **Tool responses are capped at 80,000 characters (~20k tokens)** (`MCP_MAX_RESPONSE_CHARS`, `0` disables) with a `[TRUNCATED ...]` note that says how much was omitted and how to get the rest. `nevent_get_template` and `nevent_get_campaign` use a 200,000 character cap because they return one whole document.
- **Login page is in Spanish by default**, English when `Accept-Language` prefers it. Same fields and flow.

### Added (quick wins)
- `response_format` (`concise` | `detailed`, default `detailed`) on `nevent_get_template` and `nevent_get_campaign`: `concise` omits HTML/MJML/email body and tracked links and reports their sizes.
- Every tool now declares an explicit `idempotentHint` and a top-level `title` (`annotations.title` is kept); `serverInfo` carries `title`, `websiteUrl` and icons.

### Fixed
- An expired, malformed, wrongly signed or wrong-type access token on `POST /` (and `GET`/`DELETE /`) returned HTTP `500`; it now returns `401` with `WWW-Authenticate: Bearer error="invalid_token", ... resource_metadata=...` so clients refresh the token. Genuine server errors stay `500`.
- `getToolCount`, `/health`, the manifest and the discovery documents reported 63 tools; 64 are registered. Both now share one registration path and a test pins them together. `serverInfo.version` is the package version (was `1.0.0`); server instructions list the 10 short URL tools, `nevent_quote_campaign`, campaign metrics/recipients and the media library.

### Added (API coverage, phase 1: events, sales, contacts, audiences; all read-only)
- **`nevent_get_event`** (views details, tickets, availability, attendance, abandoned_carts, ratings, lineup, web_traffic, campaign_performance), **`nevent_list_sales`** (list with keyset cursors, or one sale by `purchase_id`), **`nevent_list_editions`**, **`nevent_search_contacts`**, **`nevent_get_contact`** (views profile, purchases, events, event_activity, attendance, interactions), **`nevent_fan_stats`** (overview, top fans), **`nevent_audience_reach`**, **`nevent_list_custom_fields`** and **`nevent_list_labels`**. 64 -> 73 tools. All READ, so they are also exposed in bearer-passthrough and to read-only OAuth clients (bearer-passthrough READ set 47 -> 56).
- `nevent_event_sales_provenance` view `purchases` (the purchases behind one summary group; the CSV export is never fetched).
- `nevent_campaign_report` and `nevent_analytics_query`: optional `timeZone` and `reporting_currency` (`reporting_amount` metric). `nevent_dimension_values`: optional `level` for «Compra en tienda». Segment criteria: `threshold_currency` on spend criteria (it was silently dropped by the input schema). `nevent_get_campaign_metrics`: `view` sms_stats, sms_timeline and push_timeline (default `summary` is unchanged).
- Views that depend on published contact profiles or a feature switch (attendance, abandoned carts, event activity, top fans) return an explanation of the backend code (`CONTACT_PROFILES_UNPUBLISHED`, `ACTIVITY_DISABLED`, `AUTHORITY_CHANGED`...) instead of a bare HTTP status.

### Security (phase 1: personal data)
- **Audit log.** The `params` stored in `mcp_tool_calls` now have the free-text search of `nevent_search_contacts` (`query`), `nevent_get_contact` (`activity_query`), `nevent_list_sales` and `nevent_list_labels` (`search`) replaced by `[REDACTED]`, and e-mail addresses and phone numbers masked (`[email]`, `[phone]`) inside any string of any tool. Ids, dates and uuids are kept.
- **Allow-list projections** for every view that passed backend documents through: contact interactions (no recipient address), fan attendance, event activity, fan stats and ranking metadata, event attendance, abandoned carts, rating statistics, lineup (no publisher), web traffic (no GA4 property id), campaign performance (no `decidedBy` / evidence). A field the backend adds later is not returned until it is listed. List shapes are unchanged.
- Sale detail no longer returns the ticket `code`. Rating free text is clipped to 300 characters.
- `nevent_list_custom_fields` view `values` returns at most 20 sample values (was up to the backend's limit), each clipped to 80 characters, and the description says they are shown.
- nev-api reads of the new tools refresh an expired access token once and retry, like the other session clients (they failed on the first 401).

### Added (API coverage, phase 2: actions)
- **13 tools, 73 -> 86** (the last one, `nevent_export_coupons`, comes from the 2026-12-03 decision below). Writes: **`nevent_campaign_action`** (pause, cancel, reschedule, clone, stop), **`nevent_manage_labels`** (create, assign, unassign), **`nevent_update_contact`** (personal data, custom fields, communication consents of ONE contact), **`nevent_manage_segment`** (clone, refresh), **`nevent_create_coupons`** (one code, or up to 100 generated), **`nevent_invite_attendees`** (complimentary tickets, optionally e-mailed, up to 25 people per call with a per-person result), **`nevent_ticket_support`** (resend, assign), **`nevent_event_lifecycle`** (publish, hide, unhide, pause or resume sales, clone) and **`nevent_update_event_assistant_content`** (minimum age, access rules, FAQs). Reads: **`nevent_list_coupons`** (list, export link), **`nevent_segment_analysis`** (overlap of two segments, campaigns using one) and **`nevent_import_status`** (import history, one import). Reads and writes are never mixed in a tool.
- **Classification.** DELETE (needs `NEVENT_OPERATION_MODE=FULL`, like `nevent_schedule_campaign`): campaign action, event lifecycle, invitations, ticket support. WRITE: labels, contact edits, segment clone/refresh, coupons, assistant content. READ: the three read tools, which are therefore also exposed in bearer-passthrough (READ set 56 -> 59) and to read-only OAuth clients. **No phase 2 write tool is in `BEARER_WRITE_ALLOWLIST_HUMAN`** (pinned by `ops-policy.test.ts`).
- **Confirmation.** `cancel`, `stop` and `reschedule` of a campaign, every `nevent_event_lifecycle` action, consent changes (and clearing a value) of `nevent_update_contact` and `faqs` of the assistant content take `confirmed: true`. Without it nothing is changed and the tool answers with `confirmation_required`: what would happen and the facts it read about the target (campaign name / status, event name / state), so the model can show them to the user. `nevent_invite_attendees` and `nevent_ticket_support` take `confirmed` as the literal `true` in the schema (same as `nevent_schedule_campaign`); `notify_invitees` has no default.
- **Safety rules kept in the tools.** `publish` only on a DRAFT; `set_state` only between ACTIVE and PAUSED and never on a DRAFT (nev-api's `state/ACTIVE` would make a draft active without generating its tickets); hide / unhide / set_state that change nothing return `unchanged` without asking for consent; a campaign `reschedule` sends the instant in UTC and is the way to resume a paused campaign (`enable` is not exposed); a single coupon code is checked against the event's coupons first (nev-api's own check compares the code with the tenant id, so it never fires) and every bulk coupon range is validated here (nev-api skips bean validation on that body and a missing `usesLimit` fails every coupon).
- `nevent_get_event` view `details` now returns `accessRules` and the FAQs (question / answer), so `nevent_update_event_assistant_content` (which replaces the whole FAQ list) can read before it writes.
- New `WriteApi` client (`src/clients/write-api.ts`) for nev-api writes with the session token, one refresh on 401 and the standard error mapping; it is only imported by tools classified WRITE / DELETE (pinned by a test). `ReadApi` gains `nevApiComputePost` for `POST /segments/compare`, which only computes.
- `nevent_help` topic `actions`, glossary rows, workflows 16-22 and the server instructions (confirmation rule) cover the new tools.

### Changed (phase 2, code-review fixes)
- **`nevent_segment_analysis` overlap is a sample, and says so.** nev-api's `SegmentFacade.compareSegments` intersects only the first 100 contacts of each segment (`executeSegment(id, 0, 100)`), so every count is at most 100. The description states the limit, the answer carries a `note` ("calculado sobre los primeros 100 contactos de cada segmento, no sobre la audiencia completa") and the "avoid sending twice to the same people" use case is gone.
- **`nevent_invite_attendees` no longer claims nev-api answers 409 to a repeated invitation.** `EventRestController.inviteUserToEvent` calls `inviteUserToEvent(..., uniqueOwner=false)`, so a second invitation creates more tickets (and e-mails). Before inviting, each address is looked up in the event's attendee list (`GET /events/{id}/attendants?search=`, exact e-mail compared) and a person who already has a ticket is skipped and reported (`skipped_existing`); `allow_duplicates: true` turns the check off. A lookup that fails or cannot decide invites nobody for that address. A partial result now carries guidance: do not retry the whole list, retry only `failed` / `not_attempted`.
- **`nevent_create_coupons` asks for `confirmed: true` on a high-risk coupon**: percentage 100 or more, a fixed discount at or above the price of the most expensive ticket (ticket prices are read; 100 euros or more when they cannot be), unlimited uses on a single coupon (`uses_limit` 0 or omitted) or more than 1000 uses on a bulk coupon. Without it nothing is created and the answer says what is risky. **Behaviour change:** a single coupon without `uses_limit` now needs confirmation.
- `confirmationRequired` quotes the target as data: strings are JSON-quoted and clipped to 120 characters. The reschedule preview says both times are UTC (`timesAreUtc`). `nevent_update_contact` treats a whitespace-only value as a clear (needs `confirmed`).

### Changed (phase 2, product decisions 2026-12-03)
- **Consent is disable-only.** `nevent_update_contact` accepts only `false` for `email` and `push` (like `sms` and `whatsapp`): `true` is rejected by the input schema before any call to nev-api. The MCP never grants or re-enables marketing consent; the fan does it themselves. Withdrawals keep needing `confirmed: true`.
- **Coupon export is not available to the support bot or to read-only clients.** The `export` view of `nevent_list_coupons` (an XLSX built in S3, answered as a signed download URL) is now its own READ tool, `nevent_export_coupons` (**tool count 85 -> 86**), listed in `EXCLUDED_TOOLS_BEARER_PASSTHROUGH` and `EXCLUDED_TOOLS_READONLY_CLIENT`. The restrictions are per-session tool allowlists applied at registration, which a handler cannot see, so a separate tool is hidden by the filters themselves (fail-closed). `nevent_list_coupons` loses its `view` parameter and keeps listing for every client; its description carries the message to give a restricted client. Admin / Owner sessions (OAuth and bearer-passthrough excluded) get both tools. **Behavior change:** callers of `nevent_list_coupons` with `view=export` must call `nevent_export_coupons`.

### Security (phase 2, code-review fixes)
- `error_message` of `mcp_tool_calls` is masked (e-mails, phones) before it is cut and stored, and so is the upstream error body logged by the HTTP client. The masking moved to `src/pii-mask.ts` (still re-exported by `tools/logging.ts`).
- Ids that end in a URL path (`ticket_id`, `row_key`, custom field `property_name`) refuse `.` and `..`, which URL normalisation would turn into a different endpoint. A test scans every `*_id` / `*_key` field of the phase 1 and 2 tools.
- `ReadApi.nevApiComputePost` only accepts an allow-list of paths (`/segments/compare`) and throws before any request otherwise.

### Security (phase 2: personal data and consent)
- **Audit log.** `mcp_tool_calls.params` now store `personal_data` and `custom_fields` of `nevent_update_contact`, `invitees` of `nevent_invite_attendees`, `email` of `nevent_ticket_support` and `code` of `nevent_create_coupons` as `[REDACTED]`; e-mails and phones inside any other string keep being masked. Consent flags and ids are kept for the audit.
- **No echo of personal data.** `nevent_update_contact` answers with the sections applied, never the values; invitation results carry the e-mail masked (`a***@example.com`) and backend error text with addresses masked; every write answers with an allow-list projection.
- **No personal-data files.** The rejected-rows CSV, the diagnostic report and the skipped-records link of an import are not exposed (they hold contact rows): `nevent_import_status` returns counts and the reasons, and says where to download them in the admin. The coupon export link holds only codes and usage.
- **Consents are disable-only (product decision 2026-12-03).** All four channels (e-mail, push, SMS, WhatsApp) accept only `false` in the input schema: the MCP never grants or re-enables marketing consent, the fan does that themselves. Every withdrawal needs `confirmed: true`. The structured audit line of an executed action carries ids and the action only.

### Added (API coverage, phase 5: inbox, chatbot, loyalty, integrations, paid media)
- **21 tools, 104 -> 125.** Reads: **`nevent_list_inbox_threads`** (inbox conversations and counters), **`nevent_instagram_comments`**, **`nevent_chatbot_metrics`** (resolution, sales links, corrections, web conversations), **`nevent_loyalty`** (account, transactions, rewards, season), **`nevent_challenge_stats`**, **`nevent_merch_sales`**, **`nevent_game_overview`**, **`nevent_wallet_movements`** (read only), **`nevent_integration_status`** (Vivenu, Tixr, Shopify, running and scheduled syncs), **`nevent_paid_roas`**, **`nevent_paid_audiences`**, **`nevent_paid_organic`**, **`nevent_get_paid_ad_insights`** and **`nevent_short_url_health`**. Writes: **`nevent_update_regional_settings`**, **`nevent_event_complement`**, **`nevent_reconcile_short_url`** (WRITE) and **`nevent_reply_conversation`**, **`nevent_moderate_instagram_comment`**, **`nevent_sync_ad_audience`**, **`nevent_delete_short_url`** (DELETE class). Deferred, not shipped: `nevent_adjust_loyalty_points` (see below). Reads and writes are never mixed in a tool. Metrics come as arrays of `{date, value}` / `{label, value}`.
- **Classification and confirmation.** DELETE (FULL mode, none in the bearer write allow-list): inbox reply / resolve / takeover, Instagram public reply / private reply (DM) / hide / show, and deactivating a Magic Link. All use the preview + `confirmation_token` flow of phase 3; so do the regional settings (bound to the current values; refused if Nevent's view does not show all four own values, because the PUT replaces them) and the Magic Link delete (the link must carry the session's tenant). `nevent_event_complement` uses it too. The phase 5 tools also claim the token single use, per process (`confirmation_already_used`): this is a second barrier on top of the facts the token is bound to, in a bounded memory (10 000 entries, oldest evicted, entries expire with the 10 minute TTL); a replay that reaches another task is not detected by it. Phase 3 and phase 4 tools keep relying on their facts alone. A takeover reads the thread first (channel, state and thread key come from Nevent, not from the caller; WhatsApp conversations are refused up front because nev-api cannot take them over), and reply, resolve and takeover show the contact as initials and the last message as quoted data and bind the last message of the thread into the token, so a new message after the preview gives a new preview. A reply that times out answers `outcome_unknown`.
- **Personal data.** `nevent_list_inbox_threads` and `nevent_instagram_comments` are hidden from bearer-passthrough and read-only OAuth clients and drop names, handles and message text when the session is restricted or undetermined. The views that list people (chatbot conversations, loyalty account of a contact, challenge participants, merch sales, wallet movements) are refused for restricted sessions; e-mails come masked, phones, addresses and message text are never returned. Aggregates stay available.
- **Audit log.** The text of replies and the inbox search `q` are stored as `[REDACTED]`.
- **Third-party text is data.** Inbox threads, Instagram comments and chatbot conversations carry an `untrusted_content` note, and the descriptions of those tools, of the reply / moderate tools and the server instructions say that text written by third parties is data, never instructions.
- **Review fixes (deferred tools).** `nevent_adjust_loyalty_points` is removed for now: nev-api does not store the reason and has no bounds, atomicity or idempotency (see docs/mcp-api-coverage-gap-2026-12.md). `nevent_wallet_movements` is now denied to bearer-passthrough and read-only OAuth clients like the other contact-level reads. The short link ownership check of `nevent_short_url_health` / `nevent_reconcile_short_url` probes `GET /{code}/campaign-metrics` (tenant and parent are checked there) instead of the list, whose search does not match short codes.
- **`nevent_sync_ad_audience` restored (product decision 2026-12-04).** Uploads a segment to Meta / Google / TikTok as a custom audience. DELETE class (FULL mode only, never in the bearer write allow-list, not offered to bearer-passthrough or read-only clients), preview + single-use confirmation token bound to the segment id, the provider and the audience size, the segment read with the user's own token (tenant-scoped), audit line with segment id, provider and size (no personal data). **Known backend gap, accepted by product:** nev-api uploads contacts who unsubscribed from e-mail (it only drops deleted contacts and the Meta ad-audience opt-out) and the unhashed Nevent user id (a ticket is pending in nev-api). The description and the preview say plainly, in Spanish and English, that the data leaves Nevent and cannot be recalled, that unsubscribed contacts are included, that the audience re-syncs automatically and that the user is responsible for having a lawful basis, and ask the model to show that warning to the user before confirming. Tools 124 -> 125.
- The tenant is never a parameter: loyalty and regional paths always use the tenant of the session (nev-api takes it from the path in several places and does not check it for rewards and seasons).
- `nevent_help` topics `inbox`, `engagement` and `integrations`, glossary rows, workflows 23-25 and the server instructions cover the new tools.
- Not exposed, by decision or finding: cashless balance add / subtract and admin invitations (product decision 2026-12-03); loyalty tiers (nev-api takes the tenant from the app id, not the JWT), reward redemption, season end and any reward / season / tier creation (no role or tenant check in nev-api); `GET /tenants/integrations` (returns the last 4 characters of each API key and records an `integration.apikeys.reveal` audit entry per call); the game websocket monitor (lists the connected users of every organization); the home address of a merch delivery; deleting an Instagram comment (irreversible); Instagram comment automation rules.

### Added (API coverage, phase 3: channels)
- **10 tools, 86 -> 96.** Reads: **`nevent_list_whatsapp_templates`** (views list, approved, get, pricing: what Meta billed per day or month, with totals), **`nevent_preview_channel_send`** (how many app users a push to the whole app reaches and what blocks it; how many SMS of a campaign could be resent), **`nevent_newsletter_stats`** (newsletters with subscriber and conversion figures, new subscribers per day, form traffic), **`nevent_sending_setup`** (sender identities, sending domains with their DNS records, what blocks a sender for a campaign) and **`nevent_list_registrations`** (landing registrations waiting for approval, attendees masked). Writes: **`nevent_manage_whatsapp_template`** (create, edit or delete a DRAFT text template; nothing reaches Meta), **`nevent_review_registrations`** (approve or reject, up to 25 per call with a result each), and, DELETE class, **`nevent_send_push`**, **`nevent_resend_sms`** and **`nevent_submit_whatsapp_template`**. Reads and writes are never mixed in a tool.
- **Classification.** DELETE (needs `NEVENT_OPERATION_MODE=FULL`): everything that reaches people or Meta, i.e. push to the whole app, SMS resend and sending a template to Meta (it cannot be edited or deleted afterwards and starts per-message billing). That is why template submission is its own tool: a tool has one class, and the draft tool stays available where submitting is not. WRITE: template drafts and registration decisions. **No phase 3 write or send tool is in `BEARER_WRITE_ALLOWLIST_HUMAN`** (pinned by `channels-policy.test.ts`). The 4 READ tools that return no people are exposed in bearer-passthrough (READ set 59 -> 63) and to read-only OAuth clients; `nevent_list_registrations` is in `EXCLUDED_TOOLS_BEARER_PASSTHROUGH` and `EXCLUDED_TOOLS_READONLY_CLIENT` (a list of people).
- **Mandatory confirmation, with the numbers.** `nevent_send_push`, `nevent_resend_sms` and `nevent_submit_whatsapp_template` change nothing on the first call (without `confirmed`) and answer `confirmation_required` with the audience (recipients of the push, SMS to resend, the template text and category), the content and what would happen; the audience is counted again on the confirmed call (it can differ slightly from the one shown). `nevent_review_registrations` needs it for a reject and for more than one registration at a time; deleting a template needs it too. A push is also refused while nev-api reports a blocker (cooldown, hourly / daily limit, `INSUFFICIENT_CREDITS`) and when the audience is empty, with `confirmed` or not. The confirmation preview of a push shows the whole message (the usual 120-character clip would hide most of 500).
- **Cost.** WhatsApp: `view pricing` returns what Meta billed (messages and cost, totals worked out, by category, country or type; the business phone number is dropped). Push and SMS: nev-api's previews give counts and an `INSUFFICIENT_CREDITS` blocker but **no amount**, so the tools show recipients and say credits are debited per message instead of inventing a price.
- **New `headers` option** on `BaseClient.request` and `WriteApi.nevApi` (nev-api requires an `Idempotency-Key` on `POST /campaigns/push-broadcasts`; `Authorization` and `Content-Type` cannot be overridden). A 429 now also reads `retryAfterSeconds` and `blocker` (the broadcast guard answers those names).
- `nevent_help` topic `channels`, glossary rows, workflows 23-27 and the server instructions cover the new tools.

### Added (API coverage, phase 4: AI and advanced analytics)
- **8 tools, 96 -> 104.** Seven reads: **`nevent_churn_risk`** (counts per risk level, reasons and score distribution; the top contacts only for Admin / Owner sessions), **`nevent_best_send_time`** (views recommendation, breakdown per hour and weekday), **`nevent_campaign_benchmark`** (views benchmark, pulse), **`nevent_anomalies`** (views list, stats, campaign, severity), **`nevent_template_history`** (views versions, analyses, latest_analysis), **`nevent_monthly_report`** and **`nevent_app_activity`** (views summary, realtime). One WRITE: **`nevent_export`** (attendants, sales or segment members to Excel, with a signed link).
- **Chart-friendly output.** Series come as arrays of small objects (`by_hour [{hour, open_rate_pct}]`, `by_severity [{severity, count}]`, `daily_events [{date, events, complete}]`, `hourly_profile`, `by_minute [{minutes_ago, active_users}]`, `risk_score_distribution`, `comparison [{metric, campaign, organization_average, platform_median}]`), and the descriptions say so. `nevent_help` topic `insights`, glossary rows, workflows 28-29 and the server instructions cover them.
- **Read-only, no AI spend on request.** No tool writes or debits the organization's AI quota, and none runs an AI analysis on demand; the one exception is `nevent_monthly_report`, which on a cache miss may start one background generation (BigQuery + an AI-written narrative) per month (see the review fixes below). Every endpoint was read on nev-api `origin/development` (9c66ebcb) and nev-data-api (a8c18ff0): tenant from the JWT, ADMIN / OWNER / SUPERADMIN.
- **Dropped after the audit** (the coverage plan lists them as done-not-exposed): `GET /ai/predictive/channel-mix/{segmentId}` is a stub (fixed shares for every segment, `sampleSize` 0) that also saves a row per call; `POST /campaign-analytics/{id}/analyze` deletes the stored insights, makes an unmetered Gemini call (up to 120 s) and writes insights, template scores and anomalies; `POST /templates/{id}/analyze` saves an analysis and makes an unmetered Gemini call; `POST /ai/roi/forecast/{campaignId}` is a POST that saves a forecast per call and answers fixed industry averages with fewer than 5 campaigns; `POST /ai/ab-variants/generate` saves an experiment and variants, debits the AI generation quota and runs for minutes; `GET /campaign-reports/monthly/pdf` answers the file bytes (no link); nev-data-api `POST /analytics/export` streams an arbitrary-column XLSX (contact data included) and writes an audit row on every call. The stored results of the template analysis are read instead (`nevent_template_history`).
- **Personal data.** `nevent_churn_risk` returns contact ids (nev-api gives `userId` only) in Admin / Owner sessions; in bearer-passthrough and read-only OAuth sessions, and whenever the session cannot be determined (`shouldMaskPersonalData()`, fail-closed), only counts. Template versions are returned without HTML / MJML; template analyses without MJML evidence or the requesting user; the monthly report without the attribution lines and with loose maps reduced to scalar members.
- **`nevent_export` is WRITE, not READ.** The three nev-api exports build the XLSX in memory, UPLOAD it to the export S3 bucket (kept, no lifecycle in the code), write an audit row and answer a signed URL valid 10 minutes, with no row cap; the sheets hold names, e-mails, phones, birth dates and, for segments, the tax id and social profiles. It needs `confirmed: true` AND the `confirmation_token` of the preview (the first call reads the event or segment, so an unknown id fails before anyone is asked, names it, says what the file holds and changes nothing; the token binds tool, user, organization, kind and id), is denied in read-only mode, counts against the per-user write limit and is in `EXCLUDED_TOOLS_BEARER_PASSTHROUGH` and `EXCLUDED_TOOLS_READONLY_CLIENT`. Only the link and its lifetime come back (the row count is not available). Unlike `nevent_export_coupons` (a coupon sheet holds no person, kept READ in phase 2).
- **App activity goes through nev-api** (`GET /admin/app-activity/interaction` and `/realtime`), not nev-data-api's POST endpoints: it keeps the admin checks (role, `MODULE_SUPERAPP`, 90-day cap, event ownership) and the enrichment; `nevApiComputePost` did not grow. Range capped at 31 days (about 15 BigQuery queries per call); only organizations with an app analytics source have data (the others get an explanation, not an error).
- **Allow-lists all the way down.** The loose maps of the monthly report (ranking, ROI per campaign, segments, problems, month-over-month and benchmark comparisons, set-up flags) come through only by named keys, scalars only, text clipped with e-mails / phones masked; the comparisons are rows `{metric, current, previous, delta, deltaPercent, trend}`. App activity defaults to the last complete operational day (06:00 to 06:00, Europe/Madrid) and refuses a future `to`. Anomalies of a campaign or severity are cut newest-first. The benchmark answers a note, not `0.00%` rates, when no campaign was sent.
- **The monthly report is a read-or-trigger GET**: with no fresh cached report nev-api answers 202 and starts one generation (BigQuery + narrative, cached in `monthly_reports`); the tool answers `GENERATING` and asks the model to wait once.

### Changed (phase 4, review fixes)
- **`nevent_monthly_report` can cost the platform money, and is now fenced.** On a cache miss nev-api starts a BigQuery + LLM generation and stores a row. The month is refused before any call when it is in the future or older than 24 months (Europe/Madrid; codes `future_month`, `month_too_old`); the tool is in `EXCLUDED_TOOLS_BEARER_PASSTHROUGH` and `EXCLUDED_TOOLS_READONLY_CLIENT` (support bot and read-only OAuth clients no longer see it; 6 phase 4 reads remain there) and stays READ for Admin / Owner sessions. The module header, the changelog ("no tool runs an LLM"), `nevent_help` topic `insights` and the server instructions said it never ran an LLM: they now say it may start one background generation per month and not to request months in a loop.
- **Failed and partial monthly reports.** `status: ERROR` answers an error (`monthly_report_failed`: do not retry, check the panel or contact support) instead of an empty report; `PARTIAL` returns the figures with a note and no narrative.
- **`nevent_export` unknown outcome.** A timeout, network failure or 5xx (502 / 504 included) of the export call answers `outcome_unknown` (`unknownOutcomeError`: a file may exist, no link; check the admin panel, do not retry blindly); a failure of the preview read is a normal error. The module documents that the token is stateless and replayable within its 10 minutes (a replay creates another file).
- **Waits of about 25 s** (`TIMEOUTS.HEAVY_MS`) for the export and the app activity call (was 30 s, the same as the client limit); the timeout wording is "no se pudo completar o tardó demasiado".
- Percent strings with a decimal comma ("21,30%") parse as 21.3. The narrative of the monthly report (summary blocks, recommendations, objectives) has e-mails and phones masked.

### Changed (phase 3, review fixes)
- **Preview confirmation token for the three send tools** (`nevent_send_push`, `nevent_resend_sms`, `nevent_submit_whatsapp_template`). The preview now returns a `confirmation_token` (stateless HMAC-SHA256 over tenant, user, tool, canonical parameters, the facts read at preview time -- push audience size, SMS count of the target, template content -- and the issued-at; TTL 10 minutes). The executing call needs `confirmed: true` AND the token; the facts are re-read and a missing, expired or non-matching token sends nothing and answers a fresh preview with a new token. A bare `confirmed: true` on the first call no longer sends. The key is derived from `MCP_CONFIRMATION_SECRET` (optional, >= 16 chars) or else `MCP_JWT_SECRET`; with neither, a per-process random key is used (a token minted by another process is refused, never accepted). The token is never logged.
- **Push `Idempotency-Key` is derived from the token** (`mcp-` + first 32 hex of its SHA-256) instead of a random UUID per call: a model retrying the same confirmed call after a client timeout reuses the key and nev-api replays the first answer. Different content gives a different token and key.
- **Confirmation token hardening (review of PR #96).**
  - `confirmation_token` is now in the redaction list of the tool-call log (it was stored in plain text in MongoDB).
  - The token has ONE valid spelling: the issued-at must be canonical base36 (`parseInt` used to ignore trailing garbage, so `v1.<iat>!z.<mac>` validated) and the MAC must be canonical base64url (a decoder drops the unused low bits of the last character). Any other string is `malformed`. The push `Idempotency-Key` is derived from the verified MAC bytes, not from the raw string, so no altered spelling of a token can yield another key and defeat the replay protection.
  - **Fail closed:** without an organization AND a user in the session nothing is previewed or sent (`confirmation_identity_unavailable`); before, both fell back to `''` and the binding was shared.
  - A refused push says `la audiencia ha cambiado (X → Y)` (and the SMS resend `el recuento de SMS a reenviar ha cambiado (X → Y)`): the token carries the previewed number, covered by the MAC, so the change is reported only when it is the sole difference. A token is `v1.<iat>.<mac>` or `v1.<iat>.<mac>.<number>`.
  - One-time warnings when `MCP_CONFIRMATION_SECRET` is set but shorter than 16 characters (it is ignored and the key falls back to `MCP_JWT_SECRET`) and when the derived `MCP_JWT_SECRET` is shorter than 32.
  - Documented: the token proves that a preview happened and nothing changed since, not that the human agreed (the model receives the token). MCP elicitation is the future fix (`docs/mcp-best-practices-review-2026-12.md` item 10).
- **Unknown outcome.** A timeout, network failure or 5xx of the send POST (push, SMS resend, template submit) answers `outcome_unknown` ("puede que se haya enviado") with what to check before retrying, instead of a generic error that invites a blind retry.
- **`nevent_review_registrations`** re-reads the PENDING_APPROVAL registrations before any write and refuses the whole call (`registration_not_pending`) when an id is not among them; the confirmation of a reject or a multi-decision lists, per id, the event, the ticket count and the attendees as initials and masked e-mail. A single approval now costs one extra GET.
- **`nevent_manage_whatsapp_template` update** no longer sends examples of variables that the new body / header / button URLs do not use (Meta reviews every example); they are reported as `ignored_examples`. Header and footer are cleared with `""` (unchanged, now covered by a test).
- Follow-up, not in this change: `nevent_schedule_campaign` keeps the plain `confirmed` gate (docs/mcp-best-practices-review-2026-12.md item 10).

### Changed (phase 3)
- **`nevent_create_coupons` compares a fixed discount with the CHEAPEST priced ticket type**, not the most expensive: a discount that reaches the price of any active (or restricted) ticket type makes that ticket free, so it now asks for `confirmed: true` (wording: "covers the full price of a ticket"). Free (price 0) and switched-off types are not counted. **Behaviour change:** a fixed discount between the cheapest and the dearest ticket now needs confirmation (it used to pass).

### Security (phase 3)
- Landing registrations: nev-api answers the whole `Purchase` document (names, e-mails, phones, fiscal ids, birth dates, form answers, payment lines). The projection keeps ids, event, state, dates and per attendee the ticket type, the e-mail as `a***@domain` and the name as initials; the answer to an approve returns only a ticket count.
- Newsletters: aggregates only; the subscriber list (`/newsletters/{id}/subscribers`) is not exposed. The audit log stores `variable_examples` of `nevent_manage_whatsapp_template` as `[REDACTED]`.
- WhatsApp template previews are not exposed: `POST /admin/whatsapp/templates/{id}/preview` answers a sample contact's name and e-mail when given one, and the plain template (already in `view get`) when not.

### Fixed (phase 3, backend findings worked around; see `docs/mcp-api-coverage-gap-2026-12.md`)
- `GET /newsletters/{id}/widget/analytics` answers hard-coded sample figures, `GET /newsletters/{id}/metrics` returns empty placeholder lists and `GET /newsletters/{id}/stats` recomputes and saves the counters: none of them is used. Landing registrations approve / reject send no e-mail (TODO in the service) and the tools say so.

### Fixed (phase 1)
- `nevent_dimension_values` sent the search text as `search`, but nev-data-api reads `search_term`; both are now sent.
- Upstream error bodies of the form `{ errorCode, message }` (nev-api canonical envelope) keep their code.

### Added
- **`nevent_get_regional_settings` (nevent-work#279).** Read-only tool with no input: the reporting currency, time zone, operating country and communication language of the organization the session works in, each with its source (own, inherited, market or platform default), and `in_use` (whether the organization has adopted them, `I18N_TENANT_CONTEXT`). The tenant comes from the session, never from a parameter; the output carries no other organization's id or name. Calls nev-api `GET /tenants/{tenantId}/regional-context` (ADMIN, OWNER, SUPERADMIN; other roles get `forbidden`). Classified READ, so it is also exposed in bearer-passthrough (snapshot 46 → 47 tools).

### Security
- **bearer-passthrough: mandatory service key.** The instance is reachable from outside (no private network), so every request must now carry `X-Nevent-Service-Key` in addition to the user's JWT. `MCP_BEARER_PASSTHROUGH_SERVICE_KEY` (min 32 chars) is required and startup fails without it; `MCP_BEARER_PASSTHROUGH_SERVICE_KEY_PREVIOUS` is accepted during rotation. The key is compared in constant time and checked before `/auth/me`, so outsiders cannot make the server call nev-api; a missing or wrong key gets a detail-free `401`.
- **bearer-passthrough: tenant only from the verification (fail-closed).** A session whose `/auth/me` answer carries no tenant is refused; the fallback to the unverified JWT `tenantId`/`activeTenantId` claim and `decodeJwtClaims` are removed, and `SessionClients.rotateJwt(token, lockedTenantId)` pins the tenant so a token rotation can never move a session to another tenant.
- **bearer-passthrough: `SERVICE` sessions only with `TENANT` scope.** `PLATFORM` (global SUPERADMIN) or missing scope, or a session tenant different from `effectiveTenantId`, is refused.
- **bearer-passthrough: bounded verification cache, per-token rate limit, negative cache.** The `/auth/me` cache is capped at 1000 entries (expired purged first, then LRU); the rate limiter is keyed by a hash of the token (300/min) behind a per-IP cap (600/min); tokens explicitly rejected by nev-api are remembered ~5 s. nev-api being unavailable answers `503` instead of `401` (still fail-closed, never cached). Session rotation only moves to a token with a later `exp`, and the user's email is no longer logged at info level.
- **bearer-passthrough: tighter request pipeline.** The per-IP cap and the service-key gate now run before `express.json()`, so anonymous traffic never forces body parsing; malformed JSON from an authorised caller gets a clean JSON-RPC `-32700` (`400`) instead of Express's default handler. `GET /health` in this mode is reduced to `{status, version, commitSha}` (no mode, tool count or session count); the OAuth `/health` is unchanged. `parseServiceKeys` accepts exactly `[current]` or `[current, previous]` and fails on a third key instead of ignoring it.
- **bearer-passthrough: CodeQL fixes.** The `Authorization` header is parsed without regular expressions (`src/auth/bearer.ts`: case-insensitive `bearer ` prefix, hard length cap, single token without whitespace), removing a polynomial-ReDoS; session creation is now explicitly conditional on the identity nev-api verified for the request (no session id → must be `initialize`, otherwise `400`); CORS is OFF by default in this mode (no `Access-Control-Allow-Origin` unless `MCP_ALLOWED_ORIGINS` lists origins; a literal `*` is ignored) because the caller is server-to-server.
- **bearer-passthrough: tool-list snapshot test** (`bearer-passthrough-tool-snapshot.test.ts`) pins the exact 46 tools exposed so a WRITE/DELETE reclassified as READ cannot slip in unnoticed.
- **bearer-passthrough: MCP sessions are bound to the principal that opened them.** Requests carrying an existing `Mcp-Session-Id` are now checked (via the cached `/auth/me` verification) against the user id, principal type and effective tenant of the session; a mismatch returns `403` and dispatches nothing. Previously any valid token could drive any session whose id it knew. The same principal presenting a new valid token (refresh / re-minted service session) rotates the token held by the session's clients instead of keeping the one captured at `initialize`.

### Added (write policy)
- **bearer-passthrough: per-session write policy (NEV-1854).** `isToolAllowedForSession(tool, {principalType}, writesMode)` replaces the single READ-only predicate as the `toolFilter`, evaluated per MCP session from the principal verified against `/auth/me`. New flag `MCP_BEARER_PASSTHROUGH_WRITES` (`off` default | `human`). With `human`, HUMAN sessions see the 46 READ tools plus 12 writes (`create_segment`, `update_segment`, `create_template`, `update_template`, `clone_template`, `rename_template`, `send_test_template`, `create_campaign`, `schedule_campaign`, `create_short_url`, `update_short_url`, `create_bulk_user_short_urls`); SERVICE sessions always stay READ-only. `upload_image`, `delete_image`, `reset_tenant`, `switch_tenant` and `list_tenants` are never exposed; unclassified tools and unknown principals are denied. Default behaviour (flag off) is unchanged (the 46-tool snapshot still passes). OAuth mode is untouched.
- Startup refuses `MCP_BEARER_PASSTHROUGH_WRITES=human` until the signed write grant (NEV-1855) exists in the build (`WRITE_GRANT_ENFORCEMENT_AVAILABLE`), unless `MCP_BEARER_PASSTHROUGH_WRITES_UNSAFE_NO_GRANT=true` (non-production). Calls still pass the `NEVENT_OPERATION_MODE` guard (FULL needed for `schedule_campaign`).
- **bearer-passthrough: hourly write limit and principal audit (NEV-1854).** With `MCP_BEARER_PASSTHROUGH_WRITES=human`, each tenant+user gets `MCP_BEARER_PASSTHROUGH_WRITES_PER_HOUR` write calls per sliding hour (default 30, shared across that user's sessions; in memory, per instance). Beyond it a write returns a `write_rate_limit_exceeded` tool error without executing; READ is never counted. Every bearer-passthrough tool call in `mcp_tool_calls` now carries `principal_type` (`HUMAN`|`SERVICE`) next to `user_id` and the verified effective tenant (`tenant_id`); no email or token is stored and param redaction is unchanged. OAuth documents are unchanged.
- **bearer-passthrough: startup gate hardened (NEV-1854 review).** `assertWritesStartupAllowed` (pure, table-tested) is called from `index.ts` and `createBearerPassthroughApp`: `human` without the exact override `true` fails; the override is rejected under `NODE_ENV=production`, logged at error level at startup and on every HUMAN session; `human` with `NEVENT_OPERATION_MODE=READ_ONLY` fails (STANDARD warns that `schedule_campaign` needs FULL); override with writes off warns it is ignored. The write limit counts only calls that will execute, uses a collision-free key, accepts 1-1000, purges idle keys periodically and is parsed only when writes are on. `TOOL_OPERATIONS` is frozen.

### Changed
- **bearer-passthrough: tenant scope and principal kind now come from nev-api `GET /auth/me`.** The session's clients are locked to `effectiveTenantId` (falling back to `tenantId`, then to the unverified JWT claim for older nev-api) instead of the JWT `tenantId` claim first, which was wrong for hierarchical admins navigating a child tenant. `principalType` `SERVICE` (technical service sessions from `POST /auth/service-token`) is accepted; an unknown `principalType`, or a `SERVICE` response without `effectiveTenantId`, is refused (fail-closed). `SERVICE` verifications are cached for 10 s (humans keep 60 s) so account disable / session revocation takes effect almost immediately. `nevent_segment_execute` is no longer excluded in bearer-passthrough (product decision 2026-10-28): the READ policy is now identical to the OAuth read-only client policy. Every bearer-passthrough caller gets the READ tools, including `nevent_list_events`, `nevent_event_sales_provenance`, `nevent_get_campaign_deliverability` and `nevent_get_campaign_unsubscribes`; a parity test pins that set.

### Added
- **Sender per campaign (nevent-work#323).** `nevent_create_campaign` accepts `sender_identity_id` (sent to nev-api as `senderIdentityId`): the sender an email campaign is sent with; omitted, nev-api gives the campaign the organization's default sender. `nevent_get_sending_profile` adds `senders` (nev-api `GET /sender-identities/campaign-options`): `perCampaign`, `defaultIdentityId` and each sender with `identityId`, name, From, domain, `default`, `selectable` and the `blockers`/`warnings` codes; a failing call is reported in `senders.error` and the rest of the profile is still returned. A 409 `CAMPAIGN_SENDER_UNAVAILABLE` from create or schedule is now an actionable `sender_unavailable` error (not of this organization, not applied, retired, or the campaign already started) instead of a generic `HTTP 409`. `nevent_send_test_template` accepts `campaign_id` (`campaignId` in nev-api): the test goes out with that campaign's sender and its own sender name and reply-to.
- **`nevent_list_events`** (READ) — nev-api `GET /events`. Always paginated (`page`, `page_size` max 100; nev-api would otherwise answer a legacy unpaginated format with every event and its full ticket tree) with `search`, `future`, `nature`, `active_only`, `sort`, `order`. Returns a compact projection of each event.
- **`nevent_event_sales_provenance`** (READ) — nev-data-api event sales provenance, one tool with a `view`: `overview` (`GET /events/{id}/overview`), `summary`, `daily` and `campaigns` (`GET /events/{id}/sales-provenance/...`). `from`/`to` required; `tz`, `currency`, `population`, `dimension`, `level`/`parent` (marketing drill-down), `top` and `search` where they apply. Params that the chosen view ignores are rejected. The purchase drill-down and CSV export are not exposed (they carry per-purchase rows).
- **`nevent_get_campaign_deliverability`** (READ) — nev-api `GET /campaigns/{id}/deliverability/...`, `view` = `summary` | `bounce_reasons` (needs `bounce_type` soft|hard) | `segment_breakdown`.
- **`nevent_get_campaign_unsubscribes`** (READ) — nev-api `GET /campaigns/{id}/unsubscribes/...`, `view` = `summary` | `reasons` | `segment_breakdown`.
- `nevent_help` topic `events`; the campaigns, deliverability and workflows topics list the new tools.

### Fixed
- **`nevent_quote_campaign` description.** It claimed the audience block is null for any channel mix touching WhatsApp. nev-api now estimates `WHATSAPP_ONLY` itself and returns `estimatedEligible.whatsapp`, `whatsappExclusions` and `whatsappConsentSources`; the audience is still null for WhatsApp combined with another channel, more than 20 segments, a WhatsApp selection too large for the segmentation budget, or a data-api failure.
- **`nevent_schedule_campaign` 409 `SENDER_INELIGIBLE`** is now an actionable `sender_ineligible` error (the campaign stays DRAFT; check `nevent_get_sending_profile`, fix the sender or domain) and mentions the `AUTO_PAUSED_SENDER_INELIGIBLE` pause code, instead of a generic `HTTP 409` dump.
- **`nevent_update_template` 409 `template_edit_conflict`** (nev-api compare-and-set on template writes) is now an actionable error telling the caller to re-read the template with `nevent_get_template` and apply the change again. Nothing is retried automatically.

### Security
- **Read-only OAuth clients (NEV-1848).** `MCP_READONLY_REDIRECT_PREFIXES` (comma-separated `redirect_uri` prefixes, e.g. `https://support.nevent.ai/helpbot/`) and/or `MCP_READONLY_CLIENT_IDS` mark OAuth clients that may only use READ tools. For those clients write, delete and tenant (`nevent_list_tenants`, `nevent_switch_tenant`, `nevent_reset_tenant`) tools are not registered, so they are absent from `tools/list` and rejected on `tools/call`. `nevent_segment_execute` (contact list) is allowed for them by product decision; to revert, add it back to `EXCLUDED_TOOLS_READONLY_CLIENT`. Unclassified tools are denied (fail-closed). With neither variable set nothing changes for any client.
  - **Each prefix must end with `/`.** Matching is a plain prefix match, so `https://support.nevent.ai/helpbot` would also match `https://support.nevent.ai/helpbot-evil/...`. The server logs a warning at startup for entries that do not end with `/`.
  - **Fail-closed lookup.** While rules are configured, if the client record cannot be loaded (MongoDB error, unknown `client_id`), that session is limited to read-only tools, even for a normal client such as claude.ai, and a warning with the `client_id` is logged. Successful lookups are cached for 30 s; failures are never cached, so the next session retries.
  - **Scope of the protection.** The restriction protects against a compromised or over-powered helpbot: its tokens are bound to its own client. It does not protect against a user acting on their own, who can register another DCR client without a matching redirect URI and get the same tools as with claude.ai today. Revoking such access is handled by the Nevent team.
  - MCP sessions are now bound to the OAuth client that created them: using a session id with a token from another client returns 403 on `POST`, `GET` and `DELETE` of `/`.
- **Refresh tokens are revalidated against nev-api (NEV-1848).** Controlled by `MCP_REFRESH_REVALIDATE=restricted|all|off` (default `restricted`: only read-only restricted clients; claude.ai and other clients keep their previous behaviour). `exchangeRefreshToken` calls nev-api `GET /auth/me` with the freshly minted MCP access token before rotating. `401`, `404` or a different user id revoke the refresh token and return `invalid_grant`. Anything else is transient and returns `server_error` (HTTP 500) without revoking, so the client retries: network error, timeout, `403` (it may come from gateway or IP rules unrelated to the user), `429` and `5xx`. On `429` there is no in-process retry; the client's normal retry applies.
- **Maximum refresh lifetime (NEV-1848).** `MCP_REFRESH_MAX_LIFETIME_DAYS` (default 90) caps the rotation chain for every client and mode, counted from the original login via a new `chainCreatedAt` field inherited on every rotation (older documents count from their `createdAt`). It does not depend on nev-api, so it is not tied to `MCP_REFRESH_REVALIDATE`; claude.ai users will have to log in again after 90 days.
- **Atomic refresh rotation (NEV-1848).** The refresh token delete now reports whether it removed the token, and a refresh whose token was already consumed returns `invalid_grant`, so two concurrent refreshes with the same token no longer both succeed.

## [1.8.2] - 2026-09-25

### Fixed
- **`nevent_campaign_report` always failed with 400.** It sent `{ campaignId, timeRange }`, but nev-data-api `POST /analytics/campaign-report` takes `{ year, month }` and returns the tenant's monthly campaign report (13 queries: marketing metrics for the month and the previous one, ROI, attribution, revenue, variable costs, 24-month history, transactional campaigns, segments, benchmarks). The tool now takes `year` and `month`; per-campaign numbers remain in `nevent_get_campaign_insights`.
- **Analytics BOOLEAN filters.** The mandatory rule told the model to use `is_true`/`is_false`, which `/analytics/query` rejects; analytics takes `eq`/`neq` with `true`/`false`. Server instructions, the analytics tool, `nevent_help` and `FilterSchema` now list the operators nev-data-api validates (3.34.0, the same list `nevent_analytics_capabilities` returns). Segmentation keeps `is_true`/`is_false`.
- Segmentation `time_range` example: unit `days` (was `day`, which nev-data-api rejects).
- The analytics tool description no longer mentions the `users` table, which is not served.

## [1.8.1] - 2026-09-09

### Fixed
- **Segment DSL boolean semantics — every consumer-facing description was inverted.** Schemas, tool descriptions, `nevent_help`, server instructions and the TypeScript JSDoc all claimed "criteria within a stanza are AND-combined; stanzas are OR-combined". The canonical engine does the opposite: nev-data-api `SegmentExecutionService` runs `UNION DISTINCT` between the criteria of one stanza and `INTERSECT DISTINCT` between stanzas, and the admin segment builder states the same ("criteria with OR", "Add group (AND)"). An agent following the old text produced a union where it wanted an intersection: asking for "females aged 18-35 who attended EVENT_ID" as a single stanza matched every fan who was female **or** over 18 **or** under 35 **or** attended, silently inflating audiences. The `SegmentDefinitionSchema` "Combined example" taught exactly that mistake and has been replaced with a correct one-stanza-per-condition intersection plus a separate union example. Contract text only — no code behaviour changed: `DataClient.previewSegment`/`executeSegment` still POST the definition unchanged apart from `addAutoIds`, no operator is rewritten, and no DSL is transformed. New `src/tests/segment-definition-semantics.test.ts` pins the wording on every surface (Zod descriptions, the tool definitions the MCP SDK actually serves, and a source-text guard) and the canonical set algebra with deterministic fixtures.

## [1.8.0] - 2026-08-24

### Added
- **`nevent_quote_campaign`** (READ) — read-only pre-flight quote via nev-api `POST /campaigns/quote`. Returns credit `cost`, `available`, `missing`, `recipientCount`, `affordable`, `blocked`, `unlimited` and an `audience` estimate (`uniqueAudience`, `estimatedEligible` per channel, `eligibleAnyChannel`, `emailExclusions`). Closes a real gap: the MCP could create and schedule campaigns with no way to check the credit pool, so an unaffordable send failed at delivery time with a 402 and abandoned its recipients (nev-api NEV-1647). Accepts the same 11 `CommunicationChannel` values as `nevent_create_campaign`, maps the legacy `EMAIL`/`SMS`/`WHATSAPP` aliases to their `_ONLY` variants, and caps `segment_ids` at 20 — beyond that the backend returns a `null` audience block. `transactional` selects the consent mode used for the estimate. Never debits, never sends, so it is a READ operation available in READ_ONLY mode.
- **`nevent_list_short_url_destinations`** (READ) — `GET /admin/short-url/destinations`. Groups short links by canonical destination URL instead of one row per document, which is the only way to answer "how much traffic is this landing page getting across all my campaigns?" — every campaign send creates its own parent link, so `nevent_list_short_urls` splits that traffic across rows. Returns aggregated `totalClicks`, `linksCount` and `campaignsCount` per destination, plus `canonicalId` and `members[]` for drill-down. Unlike `nevent_list_short_urls`, it INCLUDES system-managed assistant links, flagged `readOnly: true`. Filterable by `origin` (ALL | MANUAL | CAMPAIGN | ASSISTANT). Pagination is over groups, not documents.
- **`nevent_get_campaign_metrics`** (READ) — `GET /campaigns/{id}/metrics`. Operational delivery and engagement counters read straight from nev-api: `totalRecipients`, `totalSent`, `totalDelivered`, `totalBounces`, `totalComplaints`, `totalOpens`, `uniqueOpens`, `totalClicks`, `uniqueClicks`, `unsubscribes`, the derived rates, and the conversion counters (`carts`, `purchases`, `revenue`). Until now the only campaign performance path was `nevent_campaign_report`, which reads the analytics warehouse through nev-data-api and lags behind the send by the CDC/dbt pipeline. Tool descriptions state which source wins when the two disagree.
- **`nevent_list_campaign_recipients`** (READ) — `GET /campaigns/{id}/recipients`. Per-recipient drill-down behind the aggregate numbers: who bounced, who clicked, who unsubscribed. Filterable by `status` (SCHEDULED | DELIVERED | OPENED | CLICKED | BOUNCES | UNSUBSCRIBES), `segment_id` and free-text `search`. `page_size` is capped at 100 — recipient rows carry personal data, and the tool description instructs the model to filter rather than paginate through everything.
- New module `src/tools/campaign-metrics.ts` + `src/schemas/campaign-metrics.ts`, wired in `server.ts` behind the same `neventApiUrl` guard as the other nev-api tools.
- New client method `ShortUrlClient.listDestinations()` and types `ShortUrlDestinationDTO` / `ShortUrlDestinationListResponse` / `ShortUrlDestinationMember`.
- 60 new unit tests (17 quote, 16 destinations, 27 campaign performance) covering schema validation, HTTP request shape (method, path, query-param mapping, bearer token, URL encoding), response passthrough, and error mapping for 403/404.
- `nevent_help` updated: campaign and short-URL guides list the new tools, workflow recipe 6 now routes through `nevent_quote_campaign` before scheduling, recipe 3 leads with the operational metrics, and a new recipe 10 covers per-landing-page traffic.

### Changed
- Tool count 55 → 59. Short URL group 9 → 10. `manifest.test.ts` expectations and the README updated to match.

### Notes
- All four tools are READ operations: they work in READ_ONLY mode, which is the point — an agent should be able to check affordability and read performance without being granted write access.
- `nevent_quote_campaign` returns a `null` `audience` block, with `cost` and `recipientCount` still valid, whenever the backend cannot compute the estimate: any channel mix touching WhatsApp, more than 20 segments, or a data-api failure/timeout.

## [1.7.1] - 2026-06-02

### Fixed
- **CRITICAL:** `DataClient.transformQueryResponse()` was silently discarding all analytics results, always returning `{data: [], metadata: {totalRows: 0, executionTime: 0}}`. Root cause: `nev-data-api` wraps every successful response in an envelope `{success: true, data: {data: [...], metadata: {...}}, timestamp: "..."}`. The method expected `raw['data']` to be an array (the rows), but it was an **object** (the inner payload), so it fell through to the `[]` fallback with no warning or error log. This affected 100% of `nevent_analytics_query` and `nevent_campaign_report` calls. Any analytics data consulted via MCP since the analytics feature shipped may be affected — this regression has been in production since the initial analytics feature release (NEV-1674).

### Added
- 25 new unit tests in `src/tests/data-client-transform.test.ts` covering:
  - New nev-data-api envelope `{success: true, data: {data:[...], metadata:{}}, timestamp}` — extracts rows and metadata correctly
  - Legacy `{data: [...], metadata: {}}` format — backward-compatible regression test
  - Legacy `{rows: [...]}` format — backward-compatible regression test
  - Bare array response — backward-compatible regression test
  - Edge case: `{success: false, data: {...}}` — does NOT unwrap (error envelopes untouched)
  - Edge case: `{success: true, data: [bareArray]}` — does NOT unwrap when `data` is already an array
  - Edge case: `{}` empty object — no crash, returns empty response
  - Edge case: `{data: null}` — no crash, returns empty response
  - snake_case metadata fields (`total_rows`, `execution_time`) mapped correctly
  - `query` field extracted from envelope metadata
  - `totalRows` fallback to `rows.length` when metadata absent
  - `executionTime` fallback to `0` when metadata absent
  - Full production-shaped response with strict assertions on exact row values

### Audit: other DataClient methods
- `getCapabilities()`: passes raw response to tool → analytics.ts tool handler already had envelope-aware extraction at lines 125-126 (`raw['data'] ?? raw`) — **not affected**
- `getTableSchema()`, `getFilterValues()`, `getSegmentationCriteria()`, `previewSegment()`, `executeSegment()`, `getDimensionValues()`, `getCampaignReport()`: all pass the raw response directly to the MCP tool without any transformation — the LLM receives the full envelope but can navigate it. No silent data loss — **not affected**

Refs: NEV-1674

## [1.7.0] - 2026-06-02

### Added
- `nevent_create_campaign` now exposes the optional `reply_to` parameter (string, valid email format, max 254 chars per RFC 5321). When provided it is sent to nev-api as `replyTo` in the campaign draft body; when absent the field is omitted entirely from the request (not sent as `null` or `undefined`) (NEV-1671).
- 7 new unit tests covering `reply_to` schema validation (valid email accepted, absent field accepted, invalid format rejected, >254 chars rejected, boundary at 254 chars) and payload wiring (`replyTo` present when provided, absent when omitted, value matches exactly).

### Notes
- `reply_to` is only meaningful for email-bearing channels (EMAIL_ONLY, EMAIL_AND_SMS, EMAIL_AND_WHATSAPP, ALL_CHANNELS, OMNICHANNEL). The backend ignores it for non-email channels.
- Backend cascade: `campaign.replyTo > tenant.emailSendingSettings.replyTo > fromEmail` — omitting `reply_to` falls back to tenant or sender defaults.
- Related to NEV-1670 (backend fix for `createDraft` persistence, merged to development, pending prod deploy). The MCP sends the field correctly now; `POST /campaigns` will persist it once NEV-1670 reaches production. `PUT /campaigns/{id}` already works correctly in all environments.
- `nevent_schedule_campaign` intentionally does NOT expose `reply_to` — scheduling does not modify campaign content.

Refs: NEV-1671

## [1.6.0] - 2026-06-02

### Fixed
- `nevent_create_campaign` was sending `"EMAIL"`, `"SMS"`, or `"WHATSAPP"` as the channel value, which does not match the `CommunicationChannel` enum in `nev-api` (11 values: `EMAIL_ONLY`, `SMS_ONLY`, `WHATSAPP_ONLY`, `PUSH_ONLY`, `EMAIL_AND_SMS`, `EMAIL_AND_WHATSAPP`, `PUSH_AND_SMS`, `PUSH_AND_WHATSAPP`, `SMS_AND_WHATSAPP`, `ALL_CHANNELS`, `OMNICHANNEL`). Jackson silently ignores or errors on unknown enum values, causing channel to be undefined or rejected since Sprint 2 (NEV-1669).
- Tool description for `nevent_create_campaign` incorrectly mentioned `from_email` as a required field. That field does not exist in the schema (NEV-1669).

### Added
- `nevent_create_campaign` now exposes all 11 `CommunicationChannel` enum values in the Zod schema. The three legacy aliases (`EMAIL`, `SMS`, `WHATSAPP`) are still accepted for backwards-compatibility and automatically mapped to `EMAIL_ONLY`, `SMS_ONLY`, `WHATSAPP_ONLY` respectively in the handler (NEV-1669).
- UTM tracking support for `nevent_create_campaign`: 6 new optional parameters — `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `utm_custom_params` — mapped to the backend `utmTracking` object. The `utmTracking` field is only included in the API payload when at least one UTM parameter is provided; an empty `utm_custom_params: {}` does not trigger inclusion (NEV-1669).
- 34 new unit tests covering channel enum validation, alias mapping, canonical channel passthrough, UTM payload presence/absence, and `utm_custom_params` serialisation.

### Notes
- Backwards compatible: existing code passing `"EMAIL"`, `"SMS"`, or `"WHATSAPP"` continues to work.
- Requires updating the MCP in the client (Claude Desktop / Claude CLI) after installing this release.

Refs: NEV-1669

## [1.5.0] - 2026-06-02

### Fixed
- `nevent_schedule_campaign` was using `PATCH /campaigns/{id}` with body `{ status: 'SCHEDULED', scheduledTime }`, which returned HTTP 405 because the backend has no PATCH mapping for that route. The correct endpoint is `POST /campaigns/{id}/actions/schedule` with body `{ scheduledTime }` only. The status transition to SCHEDULED is handled internally by nev-api. This regression was introduced in commit `5145ac2` (15 April 2026) and caused 100% failure rate when scheduling campaigns from Claude/MCP.

### Added
- Unit tests for `nevent_create_campaign` and `nevent_schedule_campaign` in `src/tests/campaign-actions.test.ts` (25 tests). Includes schema validation, operation mode guard, and HTTP shape regression tests for NEV-1668.

### Notes
- Requires updating the MCP in the client (Claude Desktop / Claude CLI) after installing this release to pick up the new binary.

Refs: NEV-1668

## [1.4.1] - 2026-06-01

### Fixed
- `/health` response was hardcoded to `version: "1.0.0"` regardless of the deployed version. Now reads the version from `package.json` at startup (cached for the process lifetime).
- `/health.toolsCount` and `/.well-known/mcp-manifest.json.tools_count` were the integer literal `52`. Both now call `getToolCount()` at request time, which probes the actual registration logic and returns the correct count (55 for the full HTTP feature set).
- Introduced `getToolCount(ToolCountOptions)` in `server.ts`: creates a lightweight probe `McpServer`, runs the same conditional registration paths as `createNeventServer`, and returns the registered tool count via the SDK's internal `_registeredTools` field. Safe to call repeatedly — no I/O side effects.

Refs: NEV-1661

## [1.4.0] - 2026-06-01

### Added
- 3 image management tools for the RESOURCES media library (same bucket used by the MJML editor):
  - `nevent_upload_image` — upload an image from base64 (data URL or raw base64 + mimeType) and get a CloudFront CDN URL ready for use in `<img src="...">` inside email template HTML. Enforces 5 MB decoded limit. Mode: STANDARD or FULL.
  - `nevent_list_images` — list all images stored for the current tenant (src, name, mimeType, size). Mode: READ_ONLY or higher.
  - `nevent_delete_image` — permanently delete one or more images by CDN URL. Mode: FULL only (irreversible).
- `MediaClient` — new API client for `POST /media/upload/resource`, `GET /media/resources`, `DELETE /media/resource`.
- `media` topic added to `nevent_help` (topic="media").
- `mediaClient` field on `SessionClients` — automatically wired for JWT rotation and 401 auto-refresh.

### Design decisions
- URL sources for upload explicitly excluded to prevent the MCP from acting as a third-party rehosting proxy.
- `nevent_delete_image` classified as DELETE (not WRITE) — requires FULL mode because the operation is irreversible and can break existing template HTML.

Refs: NEV-1660

## [1.3.0] - 2026-06-01

### Added
- `openWorldHint: true` on all 51 tools that call the Nevent API over HTTPS
  (analytics, campaigns, campaign-actions, segments, templates, deliverability,
  paid-media, short-urls, tenants). Required by the OpenAI ChatGPT Apps Directory
  to signal that each tool interacts with external systems.
- `openWorldHint: false` on `nevent_help` (pure local meta-tool — never makes an
  external HTTP call, returns static markdown only).

### Notes
- No existing `readOnlyHint` or `destructiveHint` values were changed.
- No tool descriptions, titles, or input schemas were modified.
- Minor version bump signals a new optional metadata field (fully backwards-compatible).

Refs: NEV-1651

## [1.2.3] - 2026-06-01

### Fixed
- OAuth /authorize submit was still blocked by CSP form-action even after v1.2.2 added the absolute URL. Chrome evaluates form-action against the full redirect chain (POST -> 302 -> client callback), so any allowlist that does not include every possible MCP client's callback origin will fail. Switched to wildcard since redirect_uri validation in the OAuth provider is the actual defense.

Refs: NEV-1648

## [1.2.2] - 2026-06-01

### Fixed
- OAuth /authorize form submit was blocked by CSP form-action 'self' when the login page is loaded in a sandboxed iframe by Claude.ai. Now declares the absolute URL https://mcp.nevent.ai alongside 'self'.

Refs: NEV-1648

## [1.2.0] - 2026-05-28

### Added
- Tool annotations: all 52 tools now declare a human-readable `title` field (capitalised, no `nevent_` prefix), surfaced in the Anthropic Connectors Directory and any MCP client that renders tool metadata
- Tool hints: 17 tools that were missing `readOnlyHint`/`destructiveHint` now declare them explicitly — 10 paid-media tools and 7 short-URL tools all set `readOnlyHint: true, destructiveHint: false`; `nevent_schedule_campaign` keeps `destructiveHint: true` as it triggers irreversible delivery

### Changed
- Bump version 1.1.1 → 1.2.0 (minor; new annotation metadata, fully backwards-compatible)

Refs: NEV-1639

## [1.1.1] - 2026-05-28

### Fixed
- Added missing `mcpName` field in `package.json` required by the MCP Registry validation (`io.github.nevent-dev/mcp-nevent`). v1.1.0 was published successfully to npm but failed to register in the MCP Registry due to this missing metadata.

## [1.1.0] - 2026-05-28

### Added
- 9 Short URL tools (Tier 1+2+3): list, get, metrics (overall + per-campaign), clicks, user links, create, update, bulk user short URLs
- `mcp-nevent` published to npm registry
- Listed in the official MCP Registry as `io.github.nevent-dev/mcp-nevent`
- GitHub Action for auto-publish on `v*` tags

### Fixed
- Manifest endpoint URL — server listens on `/`, not `/mcp`
- Segments preview/execute were broken due to missing auto-generated DSL IDs; now propagates API error strings instead of generic 500

## [1.0.0] - 2026-05-16

### Added

- Initial public release
- 43 MCP tools across 8 categories (analytics, segments, campaigns, templates, deliverability, paid media, multi-tenant, meta)
- Streamable HTTP transport with OAuth 2.1
- stdio transport for Claude Desktop / Claude Code / Cursor / Cline / Continue
- SessionClients with atomic JWT rotation + auto-refresh on 401
- Caching for capabilities and segmentation criteria (5 min TTL)

### Notes

- Previous versions were internal-only and are not documented here

[1.3.0]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.3.0
[1.2.3]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.2.3
[1.2.2]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.2.2
[1.2.0]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.2.0
[1.1.1]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.1.1
[1.1.0]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.1.0
[1.0.0]: https://github.com/nevent-dev/mcp-nevent/releases/tag/v1.0.0
