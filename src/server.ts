/**
 * Nevent MCP Server Factory
 *
 * Provides a shared factory function `createNeventServer` that creates and
 * configures a McpServer instance with all Sprint 2 tools registered.
 * This factory is transport-agnostic: the same server instance can be
 * connected to a StdioServerTransport (CLI) or to a
 * StreamableHTTPServerTransport (HTTP mode).
 *
 * ## Why a factory?
 *
 * The Streamable HTTP transport creates one McpServer per session (per the SDK
 * design). Having a factory instead of a singleton lets each new session spin
 * up its own server instance without re-importing the entry point.
 *
 * @module server
 */

// ---------------------------------------------------------------------------
// Tool count helper
// ---------------------------------------------------------------------------

/**
 * Describes which optional feature groups are active at runtime.
 * Used by `getToolCount` to compute the exact number of registered tools
 * without spawning a real McpServer session.
 */
export interface ToolCountOptions {
  /** Whether a neventApiUrl is configured (enables tenant, segment, campaign-action, media tools). */
  hasNeventApiUrl: boolean;
  /** Whether a mongoUri is configured (enables campaign, template, deliverability tools). */
  hasMongoUri: boolean;
  /** Whether a paidMediaClient is available (enables 11 paid media tools). */
  hasPaidMediaClient: boolean;
  /** Whether a shortUrlClient is available (enables 10 short URL tools). */
  hasShortUrlClient: boolean;
  /**
   * Optional allowlist predicate, mirroring `CreateNeventServerOptions.toolFilter`.
   * When provided, the probe count reflects only tools that pass the filter.
   */
  toolFilter?: (toolName: string) => boolean;
}

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DataClient } from './clients/data-client.js';
import { SessionClients } from './clients/session-clients.js';
import { registerAnalyticsTools } from './tools/analytics.js';
import { registerTenantTools } from './tools/tenants.js';
import { registerRegionalContextTools } from './tools/regional-context.js';
import { registerSegmentTools } from './tools/segments.js';
import { registerCampaignTools } from './tools/campaigns.js';
import { registerTemplateTools } from './tools/templates.js';
import { registerDeliverabilityTools } from './tools/deliverability.js';
import { registerCampaignActionTools } from './tools/campaign-actions.js';
import { registerCampaignMetricsTools } from './tools/campaign-metrics.js';
import { registerEventTools } from './tools/events.js';
import { registerEventDetailTool } from './tools/event-detail.js';
import { registerSalesTools } from './tools/sales.js';
import { registerContactTools } from './tools/contacts.js';
import { registerAudienceTools } from './tools/audience.js';
import { registerCampaignOpsTools } from './tools/campaign-ops.js';
import { registerAudienceOpsTools } from './tools/audience-ops.js';
import { registerAudienceStatusTools } from './tools/audience-status.js';
import { registerEventOpsTools } from './tools/event-ops.js';
import { registerCouponReadTools } from './tools/coupons.js';
import { registerWhatsAppTemplateReadTools } from './tools/whatsapp-templates-read.js';
import { registerWhatsAppTemplateOpsTools } from './tools/whatsapp-templates-ops.js';
import { registerChannelPreviewTool } from './tools/channel-preview.js';
import { registerChannelSendTools } from './tools/channel-sends.js';
import { registerNewsletterTools } from './tools/newsletters.js';
import { registerSendingSetupTool } from './tools/sending-setup.js';
import { registerRegistrationReadTools } from './tools/registrations-read.js';
import { registerRegistrationOpsTools } from './tools/registrations-ops.js';
import { registerAiAnalyticsTools } from './tools/ai-analytics.js';
import { registerAppActivityTool } from './tools/app-activity.js';
import { registerExportTool } from './tools/data-export.js';
import { registerInboxReadTools } from './tools/inbox-read.js';
import { registerInboxOpsTools } from './tools/inbox-ops.js';
import { registerChatbotMetricsTool } from './tools/chatbot-metrics.js';
import { registerLoyaltyReadTool } from './tools/loyalty-read.js';
import { registerLoyaltyOpsTool } from './tools/loyalty-ops.js';
import { registerEngagementTools } from './tools/engagement.js';
import { registerTenantSettingsTools } from './tools/tenant-settings.js';
import { registerIntegrationStatusTool } from './tools/integration-status.js';
import { registerPaidMediaExtraTools } from './tools/paid-media-extra.js';
import { registerPaidMediaSyncTool } from './tools/paid-media-sync.js';
import { registerShortUrlOpsTools } from './tools/short-urls-ops.js';
import { registerCampaignHealthTools } from './tools/campaign-health.js';
import { registerPaidMediaTools } from './tools/paid-media.js';
import { registerShortUrlTools } from './tools/short-urls.js';
import { registerMediaTools } from './tools/media.js';
import { PaidMediaClient } from './clients/paid-media-client.js';
import { ShortUrlClient } from './clients/short-url-client.js';
import { MediaClient } from './clients/media-client.js';
import { TemplateClient } from './clients/template-client.js';
import { applyCallObservability } from './tools/call-observability.js';
import { applyToolMetadata } from './tools/tool-metadata.js';
import { createToolCallLogger, applyLoggingToServer, type BearerPrincipalLogContext } from './tools/logging.js';
import { applyWriteRateLimit, type WriteRateLimiter } from './tools/write-rate-limit.js';
import { registerHelpTool } from './tools/help.js';
import { NEVENT_MCP_INSTRUCTIONS } from './server-instructions.js';
import { PKG_VERSION } from './version.js';

// ---------------------------------------------------------------------------
// Server identity
// ---------------------------------------------------------------------------

/** Server icons advertised in `serverInfo.icons` (MCP 2025-11-25). */
export const SERVER_ICONS = [
  { src: 'https://nevent.ai/android-chrome-512x512.png', mimeType: 'image/png', sizes: ['512x512'] },
  { src: 'https://nevent.ai/favicon.svg', mimeType: 'image/svg+xml', sizes: ['any'] },
];

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * Options for `createNeventServer`.
 */
export interface CreateNeventServerOptions {
  /**
   * Configured client for nev-data-api (data.nevent.es).
   * In HTTP mode this is a per-session client authenticated with the user's
   * own JWT token; in stdio mode it is a shared instance.
   */
  dataClient: DataClient;
  /**
   * Base URL of nev-api (e.g. `https://api.nevent.es`).
   * When provided, multi-tenant tools and Sprint 2 segment/campaign-action
   * tools are registered on the server.
   * When omitted, these tools are not registered (backwards-compatible).
   */
  neventApiUrl?: string;
  /**
   * MongoDB connection URI (e.g. `mongodb://host:27017` or Atlas connection string).
   * When provided, Sprint 2 MongoDB-backed tools (campaigns, templates,
   * deliverability) are registered on the server.
   * When omitted, these tools are not registered (backwards-compatible).
   */
  mongoUri?: string;
  /**
   * Pre-configured paid media client for nev-api `/api/ads/{provider}/...` endpoints.
   * When provided, all 11 paid media tools are registered on the server.
   * When omitted, paid media tools are not registered (backwards-compatible).
   *
   * Requires roles ADMIN | SUPERADMIN | OWNER and capability MODULE_ATTRIBUTION.
   */
  paidMediaClient?: PaidMediaClient;
  /**
   * Pre-configured short URL client for nev-api `/admin/short-url/...` endpoints.
   * When provided, all 10 short URL tools are registered on the server.
   * When omitted, short URL tools are not registered (backwards-compatible).
   *
   * Requires roles ADMIN | OWNER | SUPERADMIN.
   */
  shortUrlClient?: ShortUrlClient;
  /**
   * User identifier from the JWT `sub` claim.
   * When provided, stored in `mcp_tool_calls` documents for attribution.
   * When omitted, `user_id` is recorded as `null`.
   */
  userId?: string;
  /**
   * Lazy getter for the MCP session ID.
   * Called at each tool invocation time (not at server creation time) so
   * that the session ID can be resolved after the transport's first
   * `initialize` handshake assigns it.
   * When omitted, `session_id` is recorded as `null`.
   */
  getSessionId?: () => string | null;
  /**
   * Optional pre-built SessionClients aggregate.
   * When provided, used directly for tenant tools (maintains shared token state).
   * When omitted, a SessionClients is constructed from dataClient + paidMediaClient.
   */
  sessionClients?: SessionClients;
  /**
   * Whether to enable tool call logging to MongoDB.
   *
   * When `true` (the default) and `mongoUri` is provided, a `ToolCallLogger` is
   * instantiated and every tool handler is transparently wrapped to persist
   * latency and outcome data to the `mcp_tool_calls` collection.
   *
   * Set to `false` for sessions that must not open a MongoDB connection — most
   * importantly anonymous discovery sessions, which pass a stub URI so that
   * tool METADATA is registered without real I/O.  Setting this flag avoids
   * creating a `MongoClient` against the stub host and eliminates the background
   * DNS/connection retries that `warmUp()` would otherwise trigger.
   *
   * @default true
   */
  enableToolCallLogging?: boolean;
  /**
   * Optional allowlist predicate applied to every tool registration (NEV-1848).
   *
   * When provided, `server.tool()` is patched so a tool whose name fails the
   * predicate is never registered: it does not appear in `tools/list` and
   * `tools/call` by name returns the SDK's "tool not found" error. This is
   * stronger than registering and denying at call time.
   *
   * Used for OAuth clients restricted to read-only tools
   * (`src/config/client-restrictions.ts`). Applied AFTER the logging patch so
   * filtered tools are never wrapped or logged.
   *
   * @default undefined (no filtering)
   */
  toolFilter?: (toolName: string) => boolean;

  /**
   * Bearer-passthrough only (NEV-1854): verified principal kind and effective
   * tenant, recorded on every logged tool call.
   */
  principalLog?: BearerPrincipalLogContext;

  /**
   * Bearer-passthrough only (NEV-1854): hourly write budget. When set, every
   * WRITE/DELETE tool consumes one unit of `limiter` under `key`
   * (`tenantId:userId`); READ tools are never limited.
   */
  writeRateLimit?: { limiter: WriteRateLimiter; key: string };

  /**
   * Mask personal data (sender e-mail addresses) in tool results. Defaults to `true` for restricted sessions
   * (bearer-passthrough, which always sets `principalLog` and `toolFilter`, and read-only OAuth clients, which
   * set `toolFilter`) and to `false` for unrestricted ones (OAuth Admin / Owner, stdio).
   */
  maskPersonalData?: boolean;
}

/**
 * Patches `server.tool()` so tools failing `toolFilter` are silently skipped.
 * Must run before any `register*Tools()` call.
 */
function applyToolFilter(server: McpServer, toolFilter: (toolName: string) => boolean): void {
  const originalTool = server.tool.bind(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool = (...args: any[]): unknown => {
    if (!toolFilter(args[0] as string)) {
      return undefined;
    }
    return (originalTool as (...a: unknown[]) => unknown)(...args);
  };
}

/**
 * Resolved dependencies for {@link registerAllTools}. Presence of an optional
 * dependency is what enables the tool group that needs it.
 */
interface ToolRegistrationDeps {
  dataClient: DataClient;
  /** Enables tenant, regional, segment, campaign-action, metrics, events, health tools. */
  neventApiUrl?: string | undefined;
  /** Enables campaign, template and deliverability read tools. */
  mongoUri?: string | undefined;
  /** Enables the 11 paid media tools. */
  paidMediaClient?: PaidMediaClient | undefined;
  /** Aggregate used by the tenant tools; built from the other clients when omitted. */
  sessionClients?: SessionClients | undefined;
  /** Enables the template operation tools (clone/rename/preview/send-test). */
  templateClient?: TemplateClient | undefined;
  /** Enables the 10 short URL tools. */
  shortUrlClient?: ShortUrlClient | undefined;
  /** Enables the 3 media library tools. */
  mediaClient?: MediaClient | undefined;
}

/**
 * Registers every Nevent tool group whose dependencies are present.
 *
 * Single source of truth for WHICH tools exist: both `createNeventServer`
 * (real sessions) and `getToolCount` (the `/health`, manifest and discovery
 * counts) go through here, so the advertised count cannot drift from what is
 * actually registered.
 */
function registerAllTools(server: McpServer, deps: ToolRegistrationDeps): void {
  const { dataClient, neventApiUrl, mongoUri, paidMediaClient, sessionClients, templateClient, shortUrlClient, mediaClient } = deps;

  // Sprint 1: Analytics + Segmentation — always registered
  registerAnalyticsTools(server, dataClient);

  // Meta-tool: always registered, no external dependencies
  registerHelpTool(server);

  // Multi-tenant + nev-api tools — registered when neventApiUrl is provided
  if (neventApiUrl) {
    // Build or reuse SessionClients — ensures all clients share token state
    const sc = sessionClients ?? new SessionClients(
      dataClient,
      paidMediaClient ?? new PaidMediaClient({ baseUrl: neventApiUrl, jwtToken: '' }),
      neventApiUrl
    );

    // Tenant management (list/switch/reset)
    registerTenantTools(server, sc, neventApiUrl);

    // Regional settings of the session's own organization (nevent-work#279, L8)
    registerRegionalContextTools(server, sc, neventApiUrl);

    // Sprint 2: Segment management (list/get/create/update via nev-api)
    registerSegmentTools(server, dataClient, neventApiUrl);

    // Sprint 2: Campaign actions (create/schedule/quote via nev-api)
    registerCampaignActionTools(server, dataClient, neventApiUrl);

    // 1.8.0: Campaign performance (metrics/recipients via nev-api)
    registerCampaignMetricsTools(server, dataClient, neventApiUrl);

    // 1.9.0: Events + sales provenance, campaign deliverability + unsubscribes
    registerEventTools(server, dataClient, neventApiUrl);
    registerCampaignHealthTools(server, dataClient, neventApiUrl);

    // Coverage phase 1 (read-only): one event in depth, sales and editions, contacts,
    // audience reach, custom fields and labels.
    registerEventDetailTool(server, dataClient, neventApiUrl);
    registerSalesTools(server, dataClient, neventApiUrl);
    registerContactTools(server, dataClient, neventApiUrl);
    registerAudienceTools(server, dataClient, neventApiUrl);

    // Coverage phase 2 (actions): campaign actions, labels, contact edits, segment maintenance,
    // event lifecycle, assistant content, coupons, invitations and ticket support (WRITE / DELETE),
    // plus the read tools that go with them (coupons, segment analysis, import status).
    registerCampaignOpsTools(server, dataClient, neventApiUrl);
    registerAudienceOpsTools(server, dataClient, neventApiUrl);
    registerAudienceStatusTools(server, dataClient, neventApiUrl);
    registerEventOpsTools(server, dataClient, neventApiUrl);
    registerCouponReadTools(server, dataClient, neventApiUrl);

    // Coverage phase 3 (channels): WhatsApp templates and cost, push to the whole app, SMS resend,
    // newsletter figures, landing registrations and the e-mail sending setup. Sends and the submission
    // of a template to Meta are DELETE class (mandatory confirmation); the rest are READ or WRITE.
    registerWhatsAppTemplateReadTools(server, dataClient, neventApiUrl);
    registerWhatsAppTemplateOpsTools(server, dataClient, neventApiUrl);
    registerChannelPreviewTool(server, dataClient, neventApiUrl);
    registerChannelSendTools(server, dataClient, neventApiUrl);
    registerNewsletterTools(server, dataClient, neventApiUrl);
    registerSendingSetupTool(server, dataClient, neventApiUrl);
    registerRegistrationReadTools(server, dataClient, neventApiUrl);
    registerRegistrationOpsTools(server, dataClient, neventApiUrl);

    // Coverage phase 4 (AI and advanced analytics): churn risk, best send time, benchmark, anomalies, template
    // history, monthly report and event app activity (all READ), plus the export of personal data to a
    // spreadsheet (WRITE: it stores a file; not offered to the support bot nor to read-only clients).
    registerAiAnalyticsTools(server, dataClient, neventApiUrl);
    registerAppActivityTool(server, dataClient, neventApiUrl);
    registerExportTool(server, dataClient, neventApiUrl);
    // Coverage phase 5: inbox and Instagram comments (reads, and the replies / moderation that reach real people),
    // chatbot metrics, loyalty, challenges / merch / game / wallet movements, integration status, the organization's
    // regional settings and event complements, and the paid media tools the existing ones do not cover (ROAS,
    // audiences, organic, ad insights, audience upload).
    registerInboxReadTools(server, dataClient, neventApiUrl);
    registerInboxOpsTools(server, dataClient, neventApiUrl);
    registerChatbotMetricsTool(server, dataClient, neventApiUrl);
    registerLoyaltyReadTool(server, dataClient, neventApiUrl);
    registerLoyaltyOpsTool(server, dataClient, neventApiUrl);
    registerEngagementTools(server, dataClient, neventApiUrl);
    registerTenantSettingsTools(server, dataClient, neventApiUrl);
    registerIntegrationStatusTool(server, dataClient, neventApiUrl);
    registerPaidMediaExtraTools(server, dataClient, neventApiUrl);
    registerPaidMediaSyncTool(server, dataClient, neventApiUrl);
  }

  // Sprint 2: MongoDB-backed tools — registered when mongoUri is provided
  if (mongoUri) {
    // Campaign read tools (list/get/insights from MongoDB)
    registerCampaignTools(server, mongoUri, dataClient);

    // Email template tools (list/get from MongoDB; create/update/clone/rename/preview/test via nev-api)
    // templateClient enables the 4 operation tools (clone/rename/preview/send_test).
    registerTemplateTools(server, mongoUri, dataClient, neventApiUrl, templateClient);

    // Deliverability tools (sending profile + suppressions from MongoDB)
    registerDeliverabilityTools(server, mongoUri, dataClient, neventApiUrl);
  }

  // Paid media tools (11 tools)
  if (paidMediaClient) {
    registerPaidMediaTools(server, paidMediaClient);
  }

  // Short URL tools (10 tools)
  if (shortUrlClient) {
    registerShortUrlTools(server, shortUrlClient);
    // Coverage phase 5: code availability, click reconciliation, delete.
    registerShortUrlOpsTools(server, shortUrlClient, dataClient);
  }

  // Media library tools (3 tools)
  if (mediaClient) {
    registerMediaTools(server, mediaClient);
  }
}

/**
 * Creates a new McpServer instance and registers all Nevent tools against
 * the supplied `DataClient`.
 *
 * Each call to this function returns a fresh McpServer — callers are
 * responsible for connecting it to a transport.
 *
 * ## Registered tool sets
 *
 * - Analytics + Segmentation (9 tools): Always registered.
 * - Meta help tool (1 tool): Always registered.
 * - Multi-tenant (3 tools): Registered when neventApiUrl is provided.
 * - Segment management (4 tools): Registered when neventApiUrl is provided.
 * - Campaign read tools (3 tools): Registered when mongoUri is provided.
 * - Template tools (2-8 tools): list/get require mongoUri; create/update also
 *   require neventApiUrl; clone/rename/preview/send-test require TemplateClient.
 * - Deliverability tools (2 tools): Registered when mongoUri is provided.
 * - Campaign actions (2 tools): Registered when neventApiUrl is provided.
 * - Events + sales + contacts + audience (11 tools): Registered when neventApiUrl is provided.
 * - Phase 2 actions (12 tools: campaign action, labels, contact edit, segment maintenance and analysis,
 *   import status, event lifecycle, assistant content, coupons x2, invitations, ticket support): Registered when neventApiUrl is provided.
 * - Paid media tools (11 tools): Registered when paidMediaClient is provided.
 * - Short URL tools (10 tools): Registered when shortUrlClient is provided.
 * - Media library tools (3 tools): Registered when neventApiUrl is provided.
 *
 * @param options - Server creation options.
 * @returns A ready-to-connect McpServer with all applicable tools registered.
 */
export function createNeventServer(options: CreateNeventServerOptions): McpServer {
  const {
    dataClient,
    neventApiUrl,
    mongoUri,
    paidMediaClient,
    shortUrlClient,
    userId = null,
    getSessionId,
    sessionClients: providedSessionClients,
    enableToolCallLogging = true,
    toolFilter,
    principalLog,
    writeRateLimit,
  } = options;
  const maskPersonalData = options.maskPersonalData ?? (toolFilter !== undefined || principalLog !== undefined);

  const server = new McpServer(
    {
      name: 'nevent-mcp',
      version: PKG_VERSION,
      title: 'Nevent',
      websiteUrl: 'https://nevent.ai',
      // Public Nevent mark served by nevent.ai (nev-landing /public).
      icons: SERVER_ICONS,
    },
    { instructions: NEVENT_MCP_INSTRUCTIONS }
  );

  // Explicit idempotentHint + top-level title on every tool. Innermost wrapper:
  // applied before the observability/logging/limit/filter patches below.
  applyToolMetadata(server);

  // ---------------------------------------------------------------------------
  // Per-invocation observability (always on): one `Tool call` log line per
  // invocation and the call context that tags `Upstream API error` logs with
  // tool/userId/tenantId. Applied FIRST so it is the outermost wrapper.
  // ---------------------------------------------------------------------------
  // `dataClient` is created per MCP session in every transport (stdio: single
  // process-wide user; http OAuth and bearer-passthrough: one per session), so
  // the `activeTenantId` fallback never leaks another session's tenant.
  applyCallObservability(server, {
    userId,
    getTenantId: () => principalLog?.effectiveTenantId ?? dataClient.activeTenantId ?? null,
    getHomeTenantId: () => providedSessionClients?.homeTenantId ?? null,
    maskPersonalData,
  });

  // ---------------------------------------------------------------------------
  // Tool call logging
  //
  // When mongoUri is provided, patch server.tool() BEFORE any tools are
  // registered so that every handler is transparently wrapped with latency
  // measurement and fire-and-forget MongoDB logging.
  //
  // `getSessionId` is a lazy getter that resolves the session ID at invocation
  // time (the session ID is not available until after the first `initialize`
  // request is processed by the transport).
  // ---------------------------------------------------------------------------
  if (mongoUri && enableToolCallLogging !== false) {
    const logger = createToolCallLogger(mongoUri);
    applyLoggingToServer(server, logger, dataClient, userId, getSessionId ?? null, principalLog ?? null);

    // Warm up the MongoDB logger connection in the background so the first
    // tool call does not incur the cold-start ~200ms penalty.
    // Fire-and-forget — errors are swallowed internally by the logger.
    void logger.warmUp();
  }

  // Hourly write budget (NEV-1854) — applied after logging so a limited call
  // is still logged.
  if (writeRateLimit) {
    applyWriteRateLimit(server, writeRateLimit.limiter, writeRateLimit.key);
  }

  // Per-client allowlist (NEV-1848) — outermost wrapper, applied after logging.
  if (toolFilter) {
    applyToolFilter(server, toolFilter);
  }

  registerAllTools(server, {
    dataClient,
    neventApiUrl,
    mongoUri,
    paidMediaClient,
    sessionClients: providedSessionClients,
    // Prefer the clients owned by SessionClients (HTTP mode) when available.
    templateClient: providedSessionClients?.templateClient,
    shortUrlClient: shortUrlClient ?? providedSessionClients?.shortUrlClient,
    // stdio mode: with no SessionClients, media tools share nev-api's URL + JWT.
    mediaClient:
      providedSessionClients?.mediaClient ??
      (neventApiUrl
        ? new MediaClient({ baseUrl: neventApiUrl, jwtToken: dataClient.getJwtToken() })
        : undefined),
  });

  return server;
}

// ---------------------------------------------------------------------------
// Tool count probe
// ---------------------------------------------------------------------------

/**
 * Returns the number of tools that would be registered given the supplied
 * feature flags.
 *
 * Internally creates a lightweight "probe" McpServer, runs the same
 * conditional registration logic as `createNeventServer` (minus MongoDB
 * logging which has I/O side effects), and reads the internal
 * `_registeredTools` Map size.
 *
 * ## Why not cache this at startup?
 *
 * Called at request time (inside `/health` and `/.well-known/mcp-manifest.json`
 * handlers) so the count always reflects the runtime feature flags rather than
 * a snapshot taken at module load time. The probe is cheap — tool registration
 * is purely synchronous and involves no I/O.
 *
 * @param opts - Feature flags describing which optional groups are active.
 * @returns The exact number of tools registered under those flags.
 */
export function getToolCount(opts: ToolCountOptions): number {
  const { hasNeventApiUrl, hasMongoUri, hasPaidMediaClient, hasShortUrlClient, toolFilter } = opts;

  // Stub clients satisfy the TypeScript types but are never called —
  // registration functions only capture references, they don't invoke clients.
  const stubDataClient = new DataClient(
    { baseUrl: 'http://stub', jwtToken: 'stub' }
  );

  const probe = new McpServer(
    { name: 'nevent-mcp-probe', version: '0.0.0' },
    { instructions: '' }
  );

  if (toolFilter) {
    applyToolFilter(probe, toolFilter);
  }

  const stubPaidMediaClient = new PaidMediaClient({ baseUrl: 'http://stub', jwtToken: 'stub' });

  // Same registration path as a real HTTP session (SessionClients provided).
  registerAllTools(probe, {
    dataClient: stubDataClient,
    neventApiUrl: hasNeventApiUrl ? 'http://stub' : undefined,
    mongoUri: hasMongoUri ? 'mongodb://stub' : undefined,
    paidMediaClient: hasPaidMediaClient ? stubPaidMediaClient : undefined,
    sessionClients: hasNeventApiUrl
      ? new SessionClients(stubDataClient, stubPaidMediaClient, 'http://stub')
      : undefined,
    templateClient: hasNeventApiUrl ? new TemplateClient({ baseUrl: 'http://stub', jwtToken: 'stub' }) : undefined,
    shortUrlClient: hasShortUrlClient
      ? new ShortUrlClient({ baseUrl: 'http://stub', jwtToken: 'stub' })
      : undefined,
    mediaClient: hasNeventApiUrl ? new MediaClient({ baseUrl: 'http://stub', jwtToken: 'stub' }) : undefined,
  });

  // Access the SDK's internal tool registry via the known private field.
  // The MCP SDK (v1.x) stores registered tools in `_registeredTools`.
  // In ESM builds this is a plain object keyed by tool name; in CJS builds it
  // is a Map. We handle both: prefer Object.keys (works for both types).
  // There is no public API for the count; using the internal field is
  // intentional and the field name is stable across the SDK versions we use.
  const internal = probe as unknown as { _registeredTools: Record<string, unknown> };
  return Object.keys(internal._registeredTools).length;
}
