/**
 * Operation Mode Configuration for the Nevent MCP Server.
 *
 * Controls what categories of operations are permitted:
 *
 * - `READ_ONLY`  — Only read/query operations allowed. No side-effects. (default)
 * - `STANDARD`   — Read + write operations. No destructive deletes.
 * - `FULL`       — All operations including destructive deletes. Use with caution.
 *
 * Set via environment variable: NEVENT_OPERATION_MODE=READ_ONLY|STANDARD|FULL
 *
 * Sprint 1 tools are all READ operations and are therefore permitted in every mode.
 * Sprint 2 adds WRITE (create/update) and DELETE-equivalent (schedule) operations
 * that are gated by operation mode.
 */

import { logger } from '../logger.js';

export type OperationMode = 'READ_ONLY' | 'STANDARD' | 'FULL';

/**
 * The type of an individual tool operation.
 * - `READ`   — Query or inspection only (no side-effects).
 * - `WRITE`  — Creates or modifies resources.
 * - `DELETE` — Destroys resources (irreversible).
 */
export type OperationType = 'READ' | 'WRITE' | 'DELETE';

// ---------------------------------------------------------------------------
// Mode resolution
// ---------------------------------------------------------------------------

const VALID_MODES: ReadonlySet<OperationMode> = new Set<OperationMode>([
  'READ_ONLY',
  'STANDARD',
  'FULL',
]);

const rawMode = (process.env['NEVENT_OPERATION_MODE'] ?? '').toUpperCase();

/**
 * The active operation mode, resolved from NEVENT_OPERATION_MODE env var.
 * Defaults to READ_ONLY when the env var is absent or invalid.
 */
export const OPERATION_MODE: OperationMode = VALID_MODES.has(rawMode as OperationMode)
  ? (rawMode as OperationMode)
  : 'READ_ONLY';

if (rawMode && !VALID_MODES.has(rawMode as OperationMode)) {
  logger.warn({ rawMode }, 'Invalid NEVENT_OPERATION_MODE value — valid values are: READ_ONLY, STANDARD, FULL. Defaulting to READ_ONLY.');
}

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

/**
 * Maps each tool name to its operation type.
 * All tools must be listed here. Unknown tools are fail-closed (denied, and a
 * warning is logged) — a tool must be explicitly classified before it can run.
 */
export const TOOL_OPERATIONS: Readonly<Record<string, OperationType>> = Object.freeze({
  // Sprint 1: Analytics
  nevent_analytics_query: 'READ',
  nevent_analytics_capabilities: 'READ',
  nevent_analytics_table_schema: 'READ',
  nevent_analytics_filter_values: 'READ',
  // nevent_campaign_report — READ. Returns the tenant's monthly campaign report
  // (read-only analytics queries); it never mutates any resource.
  nevent_campaign_report: 'READ',

  // Sprint 1: Segmentation
  nevent_segmentation_criteria: 'READ',
  nevent_segment_preview: 'READ',
  nevent_segment_execute: 'READ',
  nevent_dimension_values: 'READ',

  // Sprint 1: Multi-tenant
  nevent_list_tenants: 'READ',
  nevent_switch_tenant: 'READ',
  // nevent_reset_tenant: for SUPERADMIN users this call mutates the user record
  // in the database (same endpoint as switch_tenant), so it is treated as a
  // destructive operation. Classifying it here changes nothing in FULL mode
  // (the production mode) and now blocks it in READ_ONLY / STANDARD.
  nevent_reset_tenant: 'DELETE',

  // Sprint 2: Segment management
  nevent_list_segments: 'READ',
  nevent_get_segment: 'READ',
  nevent_create_segment: 'WRITE',
  nevent_update_segment: 'WRITE',

  // Sprint 2: Campaign read tools
  nevent_list_campaigns: 'READ',
  nevent_get_campaign: 'READ',
  nevent_get_campaign_insights: 'READ',
  nevent_get_campaign_metrics: 'READ',
  nevent_list_campaign_recipients: 'READ',
  // nevent_quote_campaign: READ — the quote never debits credits and never sends.
  nevent_quote_campaign: 'READ',

  // Per-campaign deliverability and unsubscribe breakdowns (nev-api GET only)
  nevent_get_campaign_deliverability: 'READ',
  nevent_get_campaign_unsubscribes: 'READ',

  // Events (nev-api GET /events) and event sales provenance (nev-data-api GET only)
  nevent_list_events: 'READ',
  nevent_event_sales_provenance: 'READ',

  // Coverage phase 1 — all read-only (nev-api / nev-data-api GET, plus the read-only audience preview POST).
  // Contacts and sales carry personal data: they are READ like nevent_segment_execute (admin role enforced by the APIs).
  nevent_get_event: 'READ',
  nevent_list_sales: 'READ',
  nevent_list_editions: 'READ',
  nevent_search_contacts: 'READ',
  nevent_get_contact: 'READ',
  nevent_fan_stats: 'READ',
  // audience-preview is a POST only because its body is a segment definition: it estimates, sends and saves nothing.
  nevent_audience_reach: 'READ',
  nevent_list_custom_fields: 'READ',
  nevent_list_labels: 'READ',

  // Coverage phase 2 — actions (nev-api, role-checked there). Classification follows the strictest thing
  // each tool can do, like nevent_schedule_campaign:
  //  - DELETE: it can send to real people, change what the public sees, or cancel/stop a send. Needs FULL mode.
  //  - WRITE:  it creates or edits data without sending or publishing anything.
  // Not one of them is in BEARER_WRITE_ALLOWLIST_HUMAN (pinned by tests).
  // nevent_campaign_action: pause / cancel / reschedule (resumes a paused send) / clone / stop.
  nevent_campaign_action: 'DELETE',
  // nevent_event_lifecycle: publish, hide, pause/resume sales and clone (the copy is created live): public-facing.
  nevent_event_lifecycle: 'DELETE',
  // nevent_invite_attendees: creates complimentary tickets and may e-mail the invitees.
  nevent_invite_attendees: 'DELETE',
  // nevent_ticket_support: resend e-mails a ticket; assign moves it to another person and e-mails them.
  nevent_ticket_support: 'DELETE',
  // nevent_update_event_assistant_content: what the support bot tells attendees.
  nevent_update_event_assistant_content: 'WRITE',
  // nevent_manage_labels / nevent_update_contact / nevent_manage_segment: audience data, nothing is sent.
  nevent_manage_labels: 'WRITE',
  nevent_update_contact: 'WRITE',
  nevent_manage_segment: 'WRITE',
  // nevent_create_coupons: discount codes (public once shared); creates records only.
  nevent_create_coupons: 'WRITE',
  // Read-only companions: coupon list, coupon export link (hidden from bearer-passthrough and read-only OAuth clients), segment overlap/usage (POST /segments/compare computes and saves nothing),
  // import history/status (no contact data, no file links).
  nevent_list_coupons: 'READ',
  nevent_export_coupons: 'READ',
  nevent_segment_analysis: 'READ',
  nevent_import_status: 'READ',

  // Coverage phase 3 — channels (nev-api, role-checked there). Same rule as phase 2: strictest thing each tool can do.
  //  - DELETE: it sends to real people (push to the whole app, SMS resend) or hands a template to Meta (cannot be undone,
  //    starts per-message billing). Mandatory confirmation. FULL mode only. Not one of them is in BEARER_WRITE_ALLOWLIST_HUMAN.
  //  - WRITE:  local drafts (WhatsApp template create / edit / delete) and the approval of landing registrations; nothing is sent.
  nevent_send_push: 'DELETE',
  nevent_resend_sms: 'DELETE',
  nevent_submit_whatsapp_template: 'DELETE',
  nevent_manage_whatsapp_template: 'WRITE',
  nevent_review_registrations: 'WRITE',
  // Read-only companions. nevent_list_registrations lists people (masked) and is hidden from the support bot and read-only
  // clients; the others return configuration, templates, cost figures and counts only.
  nevent_list_whatsapp_templates: 'READ',
  nevent_preview_channel_send: 'READ',
  nevent_newsletter_stats: 'READ',
  nevent_sending_setup: 'READ',
  nevent_list_registrations: 'READ',

  // Coverage phase 4 — AI and advanced analytics (nev-api / nev-data-api, role-checked there). Every one reads stored or
  // computed figures: none runs an LLM, writes or spends AI quota (the routes that do were not exposed).
  nevent_churn_risk: 'READ',
  nevent_best_send_time: 'READ',
  nevent_campaign_benchmark: 'READ',
  nevent_anomalies: 'READ',
  nevent_template_history: 'READ',
  nevent_monthly_report: 'READ',
  nevent_app_activity: 'READ',
  // WRITE, not READ: each call stores a spreadsheet with personal data in S3 and writes an audit row. Excluded from
  // bearer-passthrough and read-only clients. Not in BEARER_WRITE_ALLOWLIST_HUMAN.
  nevent_export: 'WRITE',
  // Coverage phase 5 — inbox, chatbot, loyalty, integrations, paid media, short URLs. Same rule: strictest thing each tool can do.
  //  - DELETE: it answers real people (inbox reply, takeover, Instagram reply / private reply / hide), uploads customer data to an ad provider,
  //    or takes a live link offline. Mandatory preview + confirmation token. FULL mode only. None is in BEARER_WRITE_ALLOWLIST_HUMAN.
  //  - WRITE:  loyalty points adjustment (with token), regional settings (with token), event complement, click-count reconciliation.
  nevent_reply_conversation: 'DELETE',
  nevent_moderate_instagram_comment: 'DELETE',
  nevent_sync_ad_audience: 'DELETE',
  nevent_delete_short_url: 'DELETE',
  nevent_adjust_loyalty_points: 'WRITE',
  nevent_update_regional_settings: 'WRITE',
  nevent_event_complement: 'WRITE',
  nevent_reconcile_short_url: 'WRITE',
  // Read-only. Hidden from the support bot and read-only clients: the inbox and Instagram comments (what fans wrote).
  // The other reads that touch people (chatbot conversations, loyalty accounts, challenge participants, merch buyers,
  // wallet movements) refuse those views for restricted sessions by themselves (shouldMaskPersonalData) and keep the aggregates.
  nevent_list_inbox_threads: 'READ',
  nevent_instagram_comments: 'READ',
  nevent_chatbot_metrics: 'READ',
  nevent_loyalty: 'READ',
  nevent_challenge_stats: 'READ',
  nevent_merch_sales: 'READ',
  nevent_game_overview: 'READ',
  nevent_wallet_movements: 'READ',
  nevent_integration_status: 'READ',
  nevent_paid_roas: 'READ',
  nevent_paid_audiences: 'READ',
  nevent_paid_organic: 'READ',
  nevent_get_paid_ad_insights: 'READ',
  nevent_short_url_health: 'READ',

  // Sprint 2: Template tools (read from MongoDB)
  nevent_list_templates: 'READ',
  nevent_get_template: 'READ',
  nevent_create_template: 'WRITE',
  nevent_update_template: 'WRITE',

  // Sprint 3: Template operations (via nev-api)
  // clone/rename/test → WRITE (create/modify resources or send real emails)
  // preview → READ (renders server-side but mutates nothing)
  nevent_clone_template: 'WRITE',
  nevent_rename_template: 'WRITE',
  nevent_preview_template: 'READ',
  nevent_send_test_template: 'WRITE',

  // Sprint 2: Deliverability tools
  nevent_get_sending_profile: 'READ',
  nevent_get_suppressions_summary: 'READ',

  // Sprint 2: Campaign actions
  // nevent_create_campaign: WRITE — requires STANDARD or FULL mode.
  // Creating campaigns in DRAFT is a write side-effect but not destructive.
  nevent_create_campaign: 'WRITE',
  // nevent_schedule_campaign: DELETE-equivalent — requires FULL mode.
  // Scheduling triggers a real send (irreversible once the window passes),
  // so we treat it with the same caution as a destructive operation.
  nevent_schedule_campaign: 'DELETE',

  // Paid Media tools (Tier 1 + Tier 2): all READ operations
  nevent_paid_ads_status: 'READ',
  nevent_paid_ads_health: 'READ',
  nevent_list_paid_campaigns: 'READ',
  nevent_get_paid_campaign_insights: 'READ',
  nevent_paid_attribution: 'READ',
  nevent_list_paid_ad_groups: 'READ',
  nevent_get_paid_ad_group_insights: 'READ',
  nevent_get_paid_ad_group_comparative_stats: 'READ',
  nevent_get_paid_ad_group_targeting: 'READ',
  nevent_list_paid_ads: 'READ',
  nevent_get_paid_ad_creative: 'READ',

  // Short URL tools (Tier 1 + 2): READ operations
  nevent_list_short_urls: 'READ',
  nevent_get_short_url: 'READ',
  nevent_get_short_url_metrics: 'READ',
  nevent_get_short_url_campaign_metrics: 'READ',
  nevent_get_short_url_clicks: 'READ',
  nevent_list_short_url_user_links: 'READ',
  nevent_list_short_url_destinations: 'READ',

  // Short URL tools (Tier 3): WRITE operations
  nevent_create_short_url: 'WRITE',
  nevent_update_short_url: 'WRITE',
  nevent_create_bulk_user_short_urls: 'WRITE',

  // Media / image management tools
  // upload → WRITE (creates a new resource in the CDN bucket)
  // list   → READ  (no side effects)
  // delete → DELETE (irreversible removal from CDN; templates that reference
  //          the deleted URL will show broken images — treat as destructive)
  nevent_upload_image: 'WRITE',
  nevent_list_images: 'READ',
  nevent_delete_image: 'DELETE',

  // Meta tool: nevent_help — read-only, in-session guidance. Does not call
  // checkMode() itself (it has no external dependencies to gate), but is
  // classified here so it is discoverable in bearer-passthrough mode, which
  // filters the registered tool set by TOOL_OPERATIONS rather than by
  // whether the tool happens to call checkMode().
  nevent_help: 'READ',

  // nevent_get_regional_settings — READ. The regional settings (currency, time zone, country, language) of the
  // session's own organization; no input, no other tenant (nevent-work#279, L8).
  nevent_get_regional_settings: 'READ',
});

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/**
 * Returns the `OperationType` registered for a tool, or `undefined` when the
 * tool is not classified in `TOOL_OPERATIONS`.
 *
 * Exposed so other modules (e.g. the per-client read-only allowlist in
 * `client-restrictions.ts` and the bearer-passthrough allowlist in
 * `bearer-passthrough.ts`) can apply their own fail-closed policy without
 * duplicating the table.
 *
 * @param toolName — The MCP tool name to look up.
 */
export function getToolOperationType(toolName: string): OperationType | undefined {
  return TOOL_OPERATIONS[toolName];
}

/**
 * Returns `true` if the given tool is permitted in the current operation mode.
 *
 * - `READ_ONLY` permits only READ tools.
 * - `STANDARD` permits READ and WRITE tools.
 * - `FULL` permits all tools.
 *
 * Unknown tools are DENIED (fail-closed). A tool must be explicitly classified
 * in `TOOL_OPERATIONS` before it can run — this prevents a newly added tool
 * from silently bypassing the operation-mode guard (or, in bearer-passthrough
 * mode, the read-only tool allowlist) simply because nobody remembered to
 * register it here.
 *
 * @param toolName — The MCP tool name to check.
 */
export function isOperationAllowed(toolName: string): boolean {
  const operationType = TOOL_OPERATIONS[toolName];

  if (!operationType) {
    logger.warn({ toolName }, 'Unknown tool — denying operation (fail-closed).');
    return false;
  }

  switch (OPERATION_MODE) {
    case 'READ_ONLY':
      return operationType === 'READ';
    case 'STANDARD':
      return operationType === 'READ' || operationType === 'WRITE';
    case 'FULL':
      return true;
  }
}

/**
 * Returns a descriptive, actionable error message when a tool is blocked
 * by the current operation mode.
 *
 * @param toolName — The MCP tool name that was blocked.
 */
export function getOperationDeniedMessage(toolName: string): string {
  const operationType = TOOL_OPERATIONS[toolName];

  if (!operationType) {
    return (
      `Tool '${toolName}' is not registered in the operation-mode registry and is denied by default ` +
      `(fail-closed policy). Add it to TOOL_OPERATIONS in src/config/operation-mode.ts to permit it.`
    );
  }

  // These messages are read by an LLM that relays them to end users, so they state
  // plainly that this is a server-wide setting and NOT about the user's account or role.
  // The env var hint is for whoever operates the server (self-hosting).
  if (OPERATION_MODE === 'READ_ONLY' && operationType === 'WRITE') {
    return (
      `Tool '${toolName}' changes data, and the administrator of this MCP server has disabled write operations on it (server-wide setting). ` +
      `This is not related to the user's account or role, so do not ask the user to change anything on their account. ` +
      `Read-only tools still work. (Server operator: set NEVENT_OPERATION_MODE=STANDARD to enable writes.)`
    );
  }

  if (OPERATION_MODE === 'READ_ONLY' && operationType === 'DELETE') {
    return (
      `Tool '${toolName}' deletes or sends data, and the administrator of this MCP server has disabled write operations on it (server-wide setting). ` +
      `This is not related to the user's account or role, so do not ask the user to change anything on their account. ` +
      `(Server operator: set NEVENT_OPERATION_MODE=FULL to enable it.)`
    );
  }

  if (OPERATION_MODE === 'STANDARD' && operationType === 'DELETE') {
    return (
      `Tool '${toolName}' is irreversible (delete or send), and the administrator of this MCP server has not enabled irreversible operations on it (server-wide setting). ` +
      `This is not related to the user's account or role. ` +
      `(Server operator: set NEVENT_OPERATION_MODE=FULL to enable it, with caution.)`
    );
  }

  return `Tool '${toolName}' is disabled by the administrator of this MCP server (server-wide setting, not related to the user's account or role).`;
}
