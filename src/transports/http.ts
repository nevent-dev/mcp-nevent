/**
 * HTTP Transport for the Nevent MCP Server
 *
 * Implements a production-ready Express application that exposes the MCP server
 * over the Streamable HTTP transport defined in the MCP specification.
 *
 * ## Architecture
 *
 * ```
 * Express app
 *   ├── mcpAuthRouter()          — OAuth 2.1 endpoints (SDK-managed)
 *   │     ├── GET  /.well-known/oauth-authorization-server
 *   │     ├── GET  /.well-known/oauth-protected-resource
 *   │     ├── POST /register  (DCR)
 *   │     ├── GET  /authorize  → NeventOAuthProvider.authorize() (login page)
 *   │     └── POST /token
 *   │
 *   ├── POST /authorize (custom) → NeventOAuthProvider.handleLoginPost()
 *   │
 *   ├── POST /                   — MCP JSON-RPC (lazyAuthMiddleware, NEV-1776)
 *   │     ├── with Bearer token  → requireBearerAuth (unchanged)
 *   │     └── without token      → discovery-only (initialize, tools/list, ping…)
 *   │           → anonymous McpServer probe (stub clients, full tool metadata)
 *   ├── GET  /                   — MCP SSE stream (requireBearerAuth, always)
 *   ├── DELETE /                 — Session termination (requireBearerAuth, always)
 *   ├── GET  /health             — Health check (no auth)
 *   ├── GET  /                   — Public landing page (HTML/Markdown, no auth)
 *   ├── GET  /.well-known/mcp-manifest.json      — Client discovery (no auth)
 *   ├── GET  /.well-known/openai-apps-challenge  — ChatGPT domain check (no auth)
 *   └── Agent discovery (no auth, see `transports/agent-discovery.ts`)
 *         ├── GET /robots.txt                       — RFC 9309 + Content Signals
 *         ├── GET /sitemap.xml                      — Public URL list
 *         ├── GET /auth.md                          — Agent registration guide
 *         ├── GET /.well-known/api-catalog          — RFC 9727 linkset
 *         ├── GET /.well-known/mcp/server-card.json — SEP-1649 server card
 *         └── GET /.well-known/ai-catalog.json      — ARD capability manifest
 * ```
 *
 * Every response also carries an RFC 8288 `Link` header pointing at those
 * documents, so an agent that only ever sees a `401` still finds them.
 *
 * ## Lazy auth / public discovery (NEV-1776)
 *
 * MCP directory scanners (Smithery, Glama, PulseMCP) send `initialize` +
 * `tools/list` without a Bearer token. Previously the server returned 401 to
 * ALL requests, causing Smithery to show "No capabilities found".
 *
 * The `lazyAuthMiddleware` allows unauthenticated requests through if — and
 * only if — every JSON-RPC method in the body is in `DISCOVERY_METHODS`.
 * Execution methods (e.g. `tools/call`) without a token still return 401
 * with the standard `WWW-Authenticate` challenge to trigger the OAuth flow.
 *
 * Anonymous sessions are backed by a stub McpServer (no real credentials,
 * no business data) and expire after 5 minutes. A stricter
 * `discoveryRateLimiter` (30 req/min) applies to all unauthenticated requests.
 *
 * ## Session management
 *
 * Each MCP client session gets its own `StreamableHTTPServerTransport` and
 * `McpServer` instance. Sessions are keyed by `Mcp-Session-Id` header. The
 * SDK's `sessionIdGenerator` assigns UUIDs on initialization.
 *
 * A session expires after it has been idle (no request) for
 * `MCP_SESSION_IDLE_TTL_MINUTES` (default 30). Every request refreshes its
 * last-activity time. A request with an unknown or expired `Mcp-Session-Id`
 * gets HTTP 404 (client must re-initialize); a request with no session id that
 * is not `initialize` gets 400. A background sweep bounds memory.
 *
 * ## Security headers
 *
 * `helmet` is applied as the first `app.use()` call so every response —
 * including error pages from downstream middleware — carries the configured
 * security headers: `Content-Security-Policy`, `Strict-Transport-Security`,
 * `X-Frame-Options`, `X-Content-Type-Options`, `Cross-Origin-*`, etc.
 *
 * ## Rate limiting
 *
 * `express-rate-limit` is applied on all `/` (MCP) and `/authorize` endpoints to
 * prevent brute-force attacks.
 *
 * ## Origin validation and CORS
 *
 * A request carrying an `Origin` header that is not allowlisted gets `403`;
 * requests without `Origin` (server-to-server) are untouched. The allowlist is
 * `MCP_ALLOWED_ORIGINS` (comma separated) or, when unset, the claude.ai and
 * ChatGPT hosts plus the server's own origin (and localhost outside
 * production). CORS reflects only an allowed origin; `/.well-known/*` metadata
 * stays CORS-open. See `origin-policy.ts`.
 *
 * ## Signal handling
 *
 * `createHttpApp()` returns a `shutdown()` function. Signal handlers
 * (`SIGTERM`, `SIGINT`) are registered in `index.ts` — NOT here — so that
 * the same server can be started and stopped by tests without registering
 * duplicate process-level handlers.
 *
 * @module transports/http
 */

import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import rateLimit from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createNeventServer, getToolCount } from '../server.js';
import { PKG_VERSION } from '../version.js';
import {
  OAUTH_WRITES_PER_HOUR_ENV,
  WriteRateLimiter,
  parseOAuthWritesPerHour,
  writeLimitKey,
} from '../tools/write-rate-limit.js';
import { DataClient } from '../clients/data-client.js';
import { PaidMediaClient } from '../clients/paid-media-client.js';
import { SessionClients } from '../clients/session-clients.js';
import { TokenService } from '../auth/token-service.js';
import { NeventOAuthProvider, parseRefreshMaxLifetimeDays, parseRefreshRevalidateMode } from '../auth/oauth-provider.js';
import { createOAuthStores } from '../auth/oauth-stores.js';
import { ALLOWED_ORIGINS_ENV, buildOriginPolicy } from './origin-policy.js';
import {
  ANON_SESSION_IDLE_TTL_MS,
  SESSION_IDLE_TTL_ENV,
  SESSION_SWEEP_INTERVAL_MS,
  isSessionExpired,
  parseSessionIdleTtlMs,
} from './session-policy.js';
import { OPERATION_MODE } from '../config/operation-mode.js';
import {
  getClientRestrictionPolicy,
  hasClientRestrictions,
  resolveToolFilterForClient,
  validateClientRestrictionPolicy,
} from '../config/client-restrictions.js';
import { logger } from '../logger.js';
import {
  buildAgentAuthMetadata,
  buildApiCatalog,
  buildArdCatalog,
  buildAuthMarkdown,
  buildLandingHtml,
  buildLandingMarkdown,
  buildLinkHeader,
  buildMcpServerCard,
  buildRobotsTxt,
  buildSitemapXml,
} from './agent-discovery.js';

// ---------------------------------------------------------------------------
// Lazy auth — public discovery constants
// ---------------------------------------------------------------------------

/**
 * JSON-RPC methods that MCP directory scanners (Smithery, Glama, PulseMCP)
 * send during capability discovery. These are safe to serve without a Bearer
 * token because they expose only tool metadata — never user data or side
 * effects.
 *
 * Any other method (e.g. `tools/call`) arriving without Authorization will
 * receive a 401 with `WWW-Authenticate`, which triggers the standard OAuth
 * flow in real MCP clients.
 */
export const DISCOVERY_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'prompts/list',
  'resources/list',
]);

// ---------------------------------------------------------------------------
// Package metadata — read once at module load time, cached for the process
// lifetime. Never re-read on each request.
// ---------------------------------------------------------------------------

export { PKG_VERSION };

// ---------------------------------------------------------------------------
// OpenAI Apps domain verification
// ---------------------------------------------------------------------------

/**
 * Domain verification token issued by the ChatGPT app submission portal for
 * `mcp.nevent.ai`.
 *
 * Not a credential: it only proves control over the host that serves it, the
 * same way a Google site-verification file does. Kept in source so the
 * verification survives a redeploy without extra infra wiring, while
 * `OPENAI_APPS_CHALLENGE_TOKEN` allows rotating it from the task definition if
 * OpenAI re-issues a token.
 */
const DEFAULT_OPENAI_APPS_CHALLENGE_TOKEN = 'oz2XJxKzyvVmIZD2o656SgznA5ByXQxgUlININ9Thmw';

/**
 * Resolves the token served at `/.well-known/openai-apps-challenge`.
 *
 * Reads `OPENAI_APPS_CHALLENGE_TOKEN` at call time (not at module load) so the
 * value can be changed in tests and so an env override applies on the next
 * request rather than requiring a process restart.
 */
export function getOpenAiAppsChallengeToken(): string {
  const fromEnv = process.env['OPENAI_APPS_CHALLENGE_TOKEN']?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_OPENAI_APPS_CHALLENGE_TOKEN;
}

/**
 * Returns the commit SHA the running image was built from, surfaced by `/health`.
 *
 * Injected at image build time (Docker `ARG COMMIT_SHA` -> `ENV GIT_COMMIT_SHA`).
 * Read at call time. Falls back to `'unknown'` when unset or blank (local runs,
 * images built without the build arg).
 */
export function getCommitSha(): string {
  const sha = process.env['GIT_COMMIT_SHA']?.trim();
  return sha && sha.length > 0 ? sha : 'unknown';
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Configuration for the HTTP transport server.
 */
export interface HttpTransportConfig {
  /** TCP port to listen on. Default: `3000`. */
  port: number;
  /** Public HTTPS URL of the MCP server (used in OAuth metadata). */
  mcpServerUrl: URL;
  /** JWT signing secret for access tokens. */
  jwtSecret: string;
  /** MongoDB connection URI for OAuth stores. */
  mongoUri: string;
  /** nev-api base URL for credential validation and tenant endpoints. */
  neventApiUrl: string;
  /** Base URL of nev-data-api (data.nevent.es). */
  dataApiUrl: string;
  /**
   * Idle TTL of an authenticated session in ms. Defaults to
   * `MCP_SESSION_IDLE_TTL_MINUTES` (30 minutes when unset).
   */
  sessionIdleTtlMs?: number;
  /** How often idle sessions are swept, in ms. Default: 60 s. Mainly for tests. */
  sessionSweepIntervalMs?: number;
  /**
   * Max write (WRITE/DELETE) tool calls per user+tenant per hour across all of
   * the user's OAuth sessions; `0` disables the limit. Defaults to
   * `MCP_OAUTH_WRITES_PER_HOUR` (60 when unset). READ tools are never limited.
   */
  writesPerHour?: number;
}

/** Result of `createHttpApp()` — app plus a shutdown function. */
export interface HttpAppResult {
  /** Configured Express application. */
  app: express.Application;
  /**
   * Graceful shutdown function. Closes all active sessions and the MongoDB
   * connection. Should be called on SIGTERM / SIGINT from `index.ts`.
   */
  shutdown: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Transport registry
// ---------------------------------------------------------------------------

/**
 * Active MCP transport sessions, keyed by session ID.
 *
 * Each entry holds the transport, the session's DataClient (authenticated
 * with the user's own nev-api JWT), and the creation timestamp for cleanup.
 */
type ActiveSession = {
  transport: StreamableHTTPServerTransport;
  dataClient: DataClient;
  createdAt: Date;
  /** Epoch ms of the last request on this session; drives the idle TTL. */
  lastActivity: number;
  /** Responses currently open on this session (SSE streams, long tool calls); never idle while > 0. */
  openResponses: number;
  /**
   * OAuth client the session was created for. Later requests on the session
   * must come from the same client (NEV-1848): a restricted (read-only)
   * client's session can never be driven by another client's token, nor the
   * other way round.
   */
  clientId: string | undefined;
};

const activeSessions = new Map<string, ActiveSession>();

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------

/** Strict rate limiter for the auth endpoints (prevents brute-force). */
const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // 20 auth attempts per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
  // Suppress validation warnings for X-Forwarded-For when behind AWS ALB.
  // Trust proxy is set on the app (`app.set('trust proxy', 1)`), so the
  // forwarded IP is expected and safe to use for rate-limiting.
  validate: { trustProxy: false, xForwardedForHeader: false },
});

/** Moderate rate limiter for MCP JSON-RPC endpoints. */
const mcpRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 600, // 600 requests per minute per IP (Claude.ai sends many requests per tool call)
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Rate limit exceeded. Please slow down your requests.' },
  // Suppress validation warnings for X-Forwarded-For when behind AWS ALB.
  // Trust proxy is set on the app (`app.set('trust proxy', 1)`), so the
  // forwarded IP is expected and safe to use for rate-limiting.
  validate: { trustProxy: false, xForwardedForHeader: false },
});

/**
 * Strict rate limiter for unauthenticated discovery requests (NEV-1776).
 *
 * Directory scanners (Smithery, Glama, PulseMCP) typically send at most a
 * handful of probes per minute. 30 req/min per IP is generous for legitimate
 * scanners while still blocking abusive anonymous traffic.
 */
const discoveryRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // 30 anonymous requests per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many discovery requests. Please try again in a minute.' },
  validate: { trustProxy: false, xForwardedForHeader: false },
});

// ---------------------------------------------------------------------------
// createHttpApp()
// ---------------------------------------------------------------------------

/**
 * Creates and configures the Express application with all MCP and OAuth routes.
 *
 * Returns both the Express app and a `shutdown()` function. Signal handlers
 * are NOT registered here — they belong in `index.ts` to avoid registering
 * duplicate process-level handlers when the module is imported multiple times
 * (e.g., in tests).
 *
 * @param config - HTTP transport configuration.
 * @returns A promise resolving to `{ app, shutdown }`.
 *
 * @example
 * ```ts
 * const { app, shutdown } = await createHttpApp({ ... });
 * app.listen(3000);
 * process.on('SIGTERM', () => void shutdown().then(() => process.exit(0)));
 * ```
 */
export async function createHttpApp(config: HttpTransportConfig): Promise<HttpAppResult> {
  const app = express();

  // -------------------------------------------------------------------------
  // Proxy trust (must be set before any middleware that reads IP addresses)
  // -------------------------------------------------------------------------

  // The app runs behind an AWS Application Load Balancer which sets the
  // X-Forwarded-For header. Without this setting, express-rate-limit throws
  // ERR_ERL_UNEXPECTED_X_FORWARDED_FOR because Express does not trust the
  // forwarded IP by default. Value `1` means trust the first proxy hop (ALB).
  app.set('trust proxy', 1);

  // -------------------------------------------------------------------------
  // Security headers (Helmet) — applied first so every response gets them,
  // including error responses from downstream middleware.
  //
  // Design choices:
  //   • contentSecurityPolicy: restrictive defaults with 'self' for default,
  //     script, connect sources. styleSrc keeps 'unsafe-inline' because the
  //     OAuth login page (src/auth/login-page.ts) uses a <style> block and
  //     inline style="" attributes. fontSrc allows Google Fonts CDN. imgSrc
  //     allows external logos served on the login page (Nevent wordmark,
  //     Claude/ChatGPT client icons from CDNs).
  //     TODO: migrate login page to a nonce-based approach and drop
  //     'unsafe-inline' from styleSrc.
  //   • crossOriginEmbedderPolicy: disabled — COEP is not meaningful for an
  //     LLM/MCP API endpoint; enabling it would block clients that do not
  //     send CORP headers on their sub-resources.
  //   • hsts: 1 year + includeSubDomains, no preload flag (preload requires
  //     manual submission to hstspreload.org; can be enabled later).
  // -------------------------------------------------------------------------

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: [
            "'self'",
            "'unsafe-inline'", // required: login page uses <style> block + inline style attrs
            'https://fonts.googleapis.com',
          ],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: [
            "'self'",
            'data:',
            'https://admin.nevent.es',       // Nevent wordmark on login page
            'https://avatars.slack-edge.com', // Claude logo on login page
            'https://upload.wikimedia.org',   // ChatGPT logo on login page
          ],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
          // Allow form submits to any URL. The MCP server is a public OAuth provider
          // serving multiple MCP clients (Claude.ai, ChatGPT, Cursor, etc.). The real
          // defense is redirect_uri validation in oauth-provider.ts against the
          // client's DCR registration. CSP form-action is only defense-in-depth here.
          // Without wildcard, Chrome blocks the OAuth flow because it evaluates
          // form-action against the full redirect chain (POST -> 302 -> client callback).
          formAction: ['*'],
        },
      },
      crossOriginEmbedderPolicy: false,
      hsts: {
        maxAge: 31536000,       // 1 year
        includeSubDomains: true,
        preload: false,
      },
    })
  );

  // -------------------------------------------------------------------------
  // Agent discovery (RFC 8288 Link header)
  //
  // Emitted on every response — including the 401 an unauthenticated MCP call
  // receives — so an agent that bounces off auth still learns where the API
  // catalog, the docs and the auth instructions live. Registered right after
  // Helmet so it also covers responses produced by downstream middleware.
  //
  // Skipped once a client holds an `Mcp-Session-Id`: that traffic is the bulk
  // of the request volume and its client has already discovered the server, so
  // there is no reason to repeat ~600 bytes of header on every JSON-RPC reply.
  // -------------------------------------------------------------------------

  const discoveryLinkHeader = buildLinkHeader(config.mcpServerUrl);

  app.use((req: Request, res: Response, next: NextFunction): void => {
    if (!req.headers['mcp-session-id']) {
      res.setHeader('Link', discoveryLinkHeader);
    }
    next();
  });

  // -------------------------------------------------------------------------
  // Public discovery metadata CORS
  //
  // Every `/.well-known/*` document (OAuth metadata, mcp-manifest, server card,
  // api-catalog, ai-catalog, ...) is public and must be readable from any
  // browser origin. Registered before those routes so it covers the ones this
  // file serves itself as well as the SDK's OAuth metadata handlers; it also
  // answers their preflight.
  // -------------------------------------------------------------------------

  const publicMetadataCors = cors({ origin: '*' });
  app.use('/.well-known', (req: Request, res: Response, next: NextFunction): void => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      publicMetadataCors(req, res, next);
      return;
    }
    next();
  });

  // -------------------------------------------------------------------------
  // OpenAI Apps domain verification — publicly accessible, no auth required.
  //
  // The ChatGPT app submission flow issues a challenge token and does a plain
  // GET against `https://<mcp-host>/.well-known/openai-apps-challenge`. The
  // body must be the token verbatim as `text/plain` — no JSON wrapper, no
  // surrounding markup, no extra whitespace — or verification fails.
  //
  // Registered before the rate limiter and the request logger: OpenAI retries
  // the probe during submission and a 429 would abort the verification.
  // `no-store` keeps a rotated token from being served from an edge cache.
  // -------------------------------------------------------------------------

  app.get('/.well-known/openai-apps-challenge', (_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/plain').send(getOpenAiAppsChallengeToken());
  });

  // -------------------------------------------------------------------------
  // MCP manifest — publicly accessible, no auth required.
  // Enables MCP client discovery (e.g. Claude.ai connector directory).
  // -------------------------------------------------------------------------

  app.get('/.well-known/mcp-manifest.json', (_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      name: 'nevent',
      displayName: 'Nevent',
      description: 'Talk to your live-events CRM (campaigns, analytics, paid ads, segments) in Claude and ChatGPT',
      version: PKG_VERSION,
      homepage: 'https://nevent.ai/en/features/nevent-ai/',
      documentation: 'https://help.nevent.ai/en/nevent-ai/',
      repository: 'https://github.com/nevent-dev/mcp-nevent',
      license: 'MIT',
      publisher: { name: 'Nevent', url: 'https://nevent.ai' },
      support: { email: 'support@nevent.ai' },
      transport: 'streamable-http',
      endpoint: 'https://mcp.nevent.ai/',
      auth: {
        type: 'oauth2',
        metadata: 'https://mcp.nevent.ai/.well-known/oauth-authorization-server',
      },
      categories: ['marketing', 'analytics', 'crm', 'events'],
      tools_count: getToolCount({
        hasNeventApiUrl: true,
        hasMongoUri: true,
        hasPaidMediaClient: true,
        hasShortUrlClient: true,
      }),
    });
  });

  // -------------------------------------------------------------------------
  // Agent-readable discovery documents — publicly accessible, no auth required.
  //
  // `mcp.nevent.ai` is an API host: without these, a crawler or an agent-
  // readiness scanner sees only the 401 from the MCP endpoint. Each document is
  // built by a pure function in `agent-discovery.ts` (unit-tested there) and
  // cached for an hour — they only change on deploy.
  //
  // Rendered once at startup, not per request: none of them depends on the
  // request, and these are unauthenticated endpoints a scanner may hammer.
  //
  // Registered before the rate limiter for the same reason as /health: these
  // are probed in bursts by scanners and a 429 reads as "not supported".
  // -------------------------------------------------------------------------

  const discoveryToolsCount = getToolCount({
    hasNeventApiUrl: true,
    hasMongoUri: true,
    hasPaidMediaClient: true,
    hasShortUrlClient: true,
  });
  const discoveryOptions = { version: PKG_VERSION, toolsCount: discoveryToolsCount };

  /** Deploy date, used as `lastmod` in the sitemap. */
  const discoveryLastmod = new Date().toISOString().slice(0, 10);

  const robotsTxt = buildRobotsTxt(config.mcpServerUrl);
  const sitemapXml = buildSitemapXml(config.mcpServerUrl, discoveryLastmod);
  const authMarkdown = buildAuthMarkdown(config.mcpServerUrl);
  const apiCatalogJson = JSON.stringify(buildApiCatalog(config.mcpServerUrl), null, 2);
  const mcpServerCard = buildMcpServerCard(config.mcpServerUrl, discoveryOptions);
  const ardCatalog = buildArdCatalog(config.mcpServerUrl, discoveryOptions);
  const landingHtml = buildLandingHtml(config.mcpServerUrl, discoveryOptions);
  const landingMarkdown = buildLandingMarkdown(config.mcpServerUrl, discoveryOptions);

  const cacheForAnHour = (res: Response): void => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  };

  app.get('/robots.txt', (_req: Request, res: Response): void => {
    cacheForAnHour(res);
    res.type('text/plain').send(robotsTxt);
  });

  app.get('/sitemap.xml', (_req: Request, res: Response): void => {
    cacheForAnHour(res);
    res.type('application/xml').send(sitemapXml);
  });

  app.get('/auth.md', (_req: Request, res: Response): void => {
    cacheForAnHour(res);
    res.type('text/markdown').send(authMarkdown);
  });

  app.get('/.well-known/api-catalog', (_req: Request, res: Response): void => {
    cacheForAnHour(res);
    res.type('application/linkset+json').send(apiCatalogJson);
  });

  app.get('/.well-known/mcp/server-card.json', (_req: Request, res: Response): void => {
    cacheForAnHour(res);
    res.json(mcpServerCard);
  });

  // ARD requires the catalog to be readable from any origin so registries and
  // browser-based agents can fetch it directly.
  app.get('/.well-known/ai-catalog.json', (_req: Request, res: Response): void => {
    cacheForAnHour(res);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json(ardCatalog);
  });

  // -------------------------------------------------------------------------
  // Extra members on the SDK-generated OAuth metadata documents
  //
  // Both documents are produced by the SDK's `mcpAuthRouter()`. Rather than
  // re-declaring those routes — which would make this file the source of truth
  // for the OAuth fields themselves — wrap `res.json` for the specific path and
  // merge the extra members into whatever the SDK emits.
  // -------------------------------------------------------------------------

  /**
   * Merges `extra` into the JSON body the downstream handler produces for
   * `path`. Non-object bodies (an error string, an array) pass through
   * untouched.
   */
  const mergeIntoJsonResponse = (path: string, extra: Record<string, unknown>): void => {
    app.get(path, (_req: Request, res: Response, next: NextFunction): void => {
      const originalJson = res.json.bind(res);
      res.json = (body: unknown): Response => {
        if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
          return originalJson({ ...(body as Record<string, unknown>), ...extra });
        }
        return originalJson(body);
      };
      next();
    });
  };

  // RFC 8414 allows additional members, and the auth.md convention expects an
  // `agent_auth` block here so an agent can learn the registration story from
  // the document it already fetches for OAuth.
  mergeIntoJsonResponse('/.well-known/oauth-authorization-server', {
    agent_auth: buildAgentAuthMetadata(config.mcpServerUrl),
  });

  // RFC 9728 §2: the SDK omits `bearer_methods_supported`, leaving clients to
  // guess how to present the token. This server accepts it only in the
  // Authorization header, which is what `requireBearerAuth` enforces.
  mergeIntoJsonResponse('/.well-known/oauth-protected-resource', {
    bearer_methods_supported: ['header'],
  });

  // -------------------------------------------------------------------------
  // Health check — MUST be before any rate limiter or logger middleware
  // ALB sends health checks every 30s; mixing them into the rate limiter
  // pool can cause 429s that mark the target as unhealthy.
  // -------------------------------------------------------------------------

  app.get('/health', (_req: Request, res: Response): void => {
    res.json({
      status: 'ok',
      service: 'nevent-mcp',
      transport: 'http',
      version: PKG_VERSION,
      commitSha: getCommitSha(),
      toolsCount: getToolCount({
        hasNeventApiUrl: true,
        hasMongoUri: true,
        hasPaidMediaClient: true,
        hasShortUrlClient: true,
      }),
      activeSessions: activeSessions.size,
      timestamp: new Date().toISOString(),
    });
  });

  // -------------------------------------------------------------------------
  // HTTP request logger (pino-http)
  //
  // Mounted after Helmet so security headers are already applied when the
  // logger middleware runs. Emits one structured log line per request with
  // method, URL, status code, response time, and a unique request ID.
  //
  // The `req.headers.authorization` field is redacted by the shared logger's
  // redact list, so tokens never appear in the log sink.
  // -------------------------------------------------------------------------

  app.use(
    pinoHttp({
      logger,
      /**
       * Assign log level based on response outcome:
       * - 5xx or thrown error → error
       * - 4xx → warn
       * - everything else → info
       */
      customLogLevel: (_req: import('http').IncomingMessage, res: import('http').ServerResponse, err?: Error) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
      /** Human-readable success summary line. */
      customSuccessMessage: (req: import('http').IncomingMessage, res: import('http').ServerResponse) =>
        `${req.method ?? '-'} ${req.url ?? '-'} ${res.statusCode}`,
      /** Human-readable error summary line. */
      customErrorMessage: (req: import('http').IncomingMessage, res: import('http').ServerResponse, err: Error) =>
        `${req.method ?? '-'} ${req.url ?? '-'} ${res.statusCode}: ${err.message}`,
      /** Trim request serialisation to avoid duplicating header data. */
      serializers: {
        req: (req: import('pino-std-serializers').SerializedRequest) => ({
          method: req.method,
          url: req.url,
          remoteAddress: req.remoteAddress,
        }),
        res: (res: import('pino-std-serializers').SerializedResponse) => ({ statusCode: res.statusCode }),
      },
    })
  );

  // -------------------------------------------------------------------------
  // Global middleware
  // -------------------------------------------------------------------------

  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  // -------------------------------------------------------------------------
  // Origin validation + CORS
  //
  // MCP streamable HTTP requires servers to validate `Origin`. Rules:
  //   - No `Origin` header (claude.ai / ChatGPT backends, helpbot, CLI): never
  //     rejected — those callers are servers, not browsers.
  //   - `Origin` present and not in the allowlist: 403, nothing is dispatched.
  //   - `Origin` present and allowed: CORS headers reflect that single origin
  //     (never `*`, unless `MCP_ALLOWED_ORIGINS=*` is set explicitly).
  //   - `GET/HEAD/OPTIONS /.well-known/*` are public metadata: no origin check
  //     and always `Access-Control-Allow-Origin: *` (CORS-open for discovery).
  //   - The server's own origin is always allowed: the OAuth login page posts
  //     its form back to it.
  //
  // See `origin-policy.ts` for the allowlist syntax and defaults.
  // -------------------------------------------------------------------------

  const originPolicy = buildOriginPolicy({
    rawAllowedOrigins: process.env[ALLOWED_ORIGINS_ENV],
    serverUrl: config.mcpServerUrl,
    nodeEnv: process.env['NODE_ENV'],
  });
  if (originPolicy.allowAll) {
    logger.warn(`${ALLOWED_ORIGINS_ENV}=* — Origin validation disabled and CORS open to every origin`);
  } else {
    logger.info(
      { origins: originPolicy.exactOrigins, wildcards: originPolicy.wildcardOrigins },
      'Origin validation active'
    );
  }

  const restrictedCors = cors({
    // The origin was already checked by the guard below (403 when not allowed),
    // so reflecting it here only ever reflects an allowlisted origin.
    origin: (origin, cb) => cb(null, Boolean(origin) && originPolicy.isAllowed(origin as string)),
    exposedHeaders: ['Mcp-Session-Id'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID'],
  });

  app.use((req: Request, res: Response, next: NextFunction): void => {
    // Public discovery metadata (OAuth RFC 8414 / 9728, mcp-manifest, server
    // card, api-catalog...): no origin check. Its CORS (`*`) is applied by the
    // dedicated `/.well-known` middleware registered earlier.
    if (req.path.startsWith('/.well-known/') && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      next();
      return;
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && !originPolicy.isAllowed(origin)) {
      // Browsers send `Origin: null` on a form POST that followed a cross-site
      // redirect. The login form is credential-gated (email + password in the
      // body), so it is the one place a `null` origin is tolerated.
      const isLoginFormPost = origin === 'null' && req.method === 'POST' && req.path === '/authorize';
      if (!isLoginFormPost) {
        logger.warn({ origin, method: req.method, path: req.path }, 'Request rejected: Origin not allowed');
        res.status(403).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Forbidden: Origin not allowed' },
          id: null,
        });
        return;
      }
    }
    restrictedCors(req, res, next);
  });

  // -------------------------------------------------------------------------
  // OAuth stores + provider
  // -------------------------------------------------------------------------

  const stores = await createOAuthStores(config.mongoUri);
  const tokenService = new TokenService(config.jwtSecret);

  const provider = new NeventOAuthProvider({
    stores,
    tokenService,
    neventApiUrl: config.neventApiUrl,
    mcpServerUrl: config.mcpServerUrl,
    refreshMaxLifetimeDays: parseRefreshMaxLifetimeDays(process.env['MCP_REFRESH_MAX_LIFETIME_DAYS']),
    refreshRevalidate: parseRefreshRevalidateMode(process.env['MCP_REFRESH_REVALIDATE']),
  });

  // Startup report of the per-client restriction rules (NEV-1848).
  const restrictionPolicy = getClientRestrictionPolicy();
  if (hasClientRestrictions(restrictionPolicy)) {
    logger.info(
      {
        readOnlyRedirectPrefixes: restrictionPolicy.redirectPrefixes,
        readOnlyClientIds: restrictionPolicy.clientIds.size,
      },
      'Read-only OAuth client restrictions active'
    );
    for (const warning of validateClientRestrictionPolicy(restrictionPolicy)) {
      logger.warn(warning);
    }
  }

  const resolveToolFilter = (clientId: string | undefined) =>
    resolveToolFilterForClient(clientId, (id) => provider.clientsStore.getClient(id));

  /** `true` when the request's token belongs to the client that owns the session. */
  function callerOwnsSession(req: Request, sessionId: string): boolean {
    return req.auth?.clientId === activeSessions.get(sessionId)?.clientId;
  }

  // -------------------------------------------------------------------------
  // Session lifetime — idle TTL + 404 for unknown sessions
  //
  // A session expires after `sessionIdleTtlMs` WITHOUT requests (each request
  // refreshes `lastActivity`), not after a fixed time since creation. The
  // lookup helpers below also enforce the TTL on access, so an expired session
  // is never served even if the periodic sweep has not run yet.
  // -------------------------------------------------------------------------

  const sessionIdleTtlMs =
    config.sessionIdleTtlMs ?? parseSessionIdleTtlMs(process.env[SESSION_IDLE_TTL_ENV]);

  // -------------------------------------------------------------------------
  // Per-user write budget (OAuth sessions)
  //
  // One limiter for the whole app, keyed by tenant+user, so opening a new
  // session does not reset the budget. WRITE/DELETE tools consume a unit;
  // READ tools are never limited. `0` disables it.
  // -------------------------------------------------------------------------

  let writesPerHour = config.writesPerHour;
  if (writesPerHour === undefined) {
    const parsed = parseOAuthWritesPerHour(process.env[OAUTH_WRITES_PER_HOUR_ENV]);
    if (parsed.invalid) {
      logger.error(
        { value: process.env[OAUTH_WRITES_PER_HOUR_ENV], using: parsed.value },
        `${OAUTH_WRITES_PER_HOUR_ENV} is invalid (expected an integer 0-1000); using the default`
      );
    }
    writesPerHour = parsed.value;
  }
  const writeLimiter = writesPerHour > 0 ? new WriteRateLimiter(writesPerHour) : undefined;
  const stopWritePurge = writeLimiter?.startPurgeTimer();
  logger.info(
    { writesPerHour: writeLimiter ? writesPerHour : 'disabled' },
    'OAuth per-user write limit'
  );

  /** Closes and forgets an authenticated session (idempotent). */
  function dropSession(sessionId: string, reason: string): void {
    const session = activeSessions.get(sessionId);
    if (!session) return;
    logger.info({ sessionId, reason }, 'Closing session');
    activeSessions.delete(sessionId);
    session.transport.close().catch(() => {
      // Ignore errors during cleanup — session may already be closed
    });
  }

  /** Returns the live (non-expired) authenticated session, expiring it on access if idle. */
  function findSession(sessionId: string | undefined): ActiveSession | undefined {
    if (!sessionId) return undefined;
    const session = activeSessions.get(sessionId);
    if (!session) return undefined;
    if (isSessionExpired(session, Date.now(), sessionIdleTtlMs)) {
      dropSession(sessionId, 'idle-expired');
      return undefined;
    }
    return session;
  }

  /**
   * Marks the session active now and tracks the response as open until it
   * closes. While any response is open (an SSE stream on `GET /`, a long tool
   * call) the session is never considered idle; the idle clock restarts when
   * the last one closes.
   */
  function touchSession(session: { lastActivity: number; openResponses: number }, res: Response): void {
    session.lastActivity = Date.now();
    session.openResponses++;
    res.once('close', () => {
      session.openResponses = Math.max(0, session.openResponses - 1);
      session.lastActivity = Date.now();
    });
  }

  /** Returns the live anonymous discovery session, expiring it on access if idle. */
  function findAnonSession(sessionId: string | undefined): AnonSession | undefined {
    if (!sessionId) return undefined;
    const session = anonSessions.get(sessionId);
    if (!session) return undefined;
    if (isSessionExpired(session, Date.now(), ANON_SESSION_IDLE_TTL_MS)) {
      anonSessions.delete(sessionId);
      session.transport.close().catch(() => undefined);
      return undefined;
    }
    return session;
  }

  /**
   * HTTP 404 for a session id the server does not know (never created,
   * expired, or lost in a restart/deploy). The MCP streamable HTTP spec
   * requires 404 so the client re-initialises; a 400 would read as a client bug.
   */
  function sendSessionNotFound(res: Response): void {
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found: the session expired or is unknown. Start a new session by sending an initialize request.' },
      id: null,
    });
  }

  // -------------------------------------------------------------------------
  // POST /authorize — custom handler for HTML form submission
  //
  // IMPORTANT: This MUST be registered BEFORE the mcpAuthRouter because the
  // SDK's authorization handler uses `router.all('/')` on `/authorize`, which
  // intercepts both GET and POST. If the SDK handler runs first on a POST,
  // it calls `provider.authorize()` which re-renders the login page instead
  // of processing the submitted credentials via `handleLoginPost()`.
  // -------------------------------------------------------------------------

  app.post('/authorize', authRateLimiter, async (req: Request, res: Response): Promise<void> => {
    logger.info(
      {
        // email is not a secret, but we omit it here to avoid PII in logs by default.
        // client_id and redirect_uri are safe to log for audit traceability.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        client_id: req.body?.client_id ?? 'missing',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        redirect_uri: req.body?.redirect_uri ?? 'missing',
      },
      'POST /authorize'
    );
    try {
      await provider.handleLoginPost(req.body as Parameters<typeof provider.handleLoginPost>[0], res);
    } catch (err) {
      logger.error({ err }, 'Error in POST /authorize');
      if (!res.headersSent) {
        res.status(500).send('Internal server error during authorization');
      }
    }
  });

  // -------------------------------------------------------------------------
  // OAuth 2.1 router (SDK-managed endpoints)
  // -------------------------------------------------------------------------

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.mcpServerUrl,
      scopesSupported: ['mcp:tools'],
      resourceName: 'Nevent MCP Server',
    })
  );

  // -------------------------------------------------------------------------
  // Bearer auth middleware for MCP endpoints
  // -------------------------------------------------------------------------

  const bearerAuth = requireBearerAuth({
    verifier: provider,
    requiredScopes: [],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpServerUrl),
  });

  // -------------------------------------------------------------------------
  // Anonymous discovery sessions (NEV-1776)
  //
  // Directory scanners (Smithery, Glama, PulseMCP) send `initialize` +
  // `tools/list` without a Bearer token. We serve them from lightweight
  // anonymous sessions backed by a stub McpServer (no real credentials,
  // no business data). Anonymous sessions are short-lived (ANON_SESSION_MAX_AGE_MS)
  // and cleaned up by the same orphan-cleanup interval used for real sessions.
  // -------------------------------------------------------------------------

  /** Registry of active anonymous (unauthenticated) discovery sessions. */
  type AnonSession = {
    transport: StreamableHTTPServerTransport;
    createdAt: Date;
    /** Epoch ms of the last request on this session; drives the idle TTL. */
    lastActivity: number;
    /** Responses currently open on this session; never idle while > 0. */
    openResponses: number;
  };
  const anonSessions = new Map<string, AnonSession>();

  // -------------------------------------------------------------------------
  // Lazy auth middleware (NEV-1776)
  //
  // Replaces the direct `bearerAuth` call on POST /. Decision tree:
  //
  //   1. Request has Authorization header → full bearerAuth (unchanged behaviour).
  //   2. Request has no Authorization AND existing mcp-session-id that belongs
  //      to an anonymous session → allow (scanner resuming discovery).
  //   3. Request has no Authorization AND is a new initialize request → allow
  //      (scanner starting a fresh discovery probe) — hits discoveryRateLimiter.
  //   4. Request has no Authorization AND all JSON-RPC methods in the body are
  //      in DISCOVERY_METHODS → allow (scanner sending tools/list on anon session).
  //   5. Anything else without Authorization → 401 with WWW-Authenticate,
  //      triggering the standard OAuth flow in real MCP clients.
  //
  // The WWW-Authenticate header format matches what `requireBearerAuth` emits
  // so that existing OAuth clients (Claude.ai, ChatGPT) see the same challenge.
  // -------------------------------------------------------------------------

  /**
   * Returns true when every JSON-RPC method in the body (single request or
   * batch array) is in the `DISCOVERY_METHODS` allowlist.
   */
  function isDiscoveryOnly(body: unknown): boolean {
    if (!body || typeof body !== 'object') return false;
    const requests = Array.isArray(body) ? body : [body];
    return requests.every((r) => {
      if (!r || typeof r !== 'object') return false;
      const method = (r as Record<string, unknown>)['method'];
      return typeof method === 'string' && DISCOVERY_METHODS.has(method);
    });
  }

  /**
   * 401 response whose `WWW-Authenticate` header matches the RFC 6750 §3.1
   * "error" format expected by the MCP SDK's `requireBearerAuth` middleware.
   *
   * Using `error="invalid_token"` (not `realm=`) is the RFC-compliant way to
   * signal that the resource requires a valid Bearer token and allows MCP
   * clients (Claude.ai, ChatGPT) to parse the challenge and launch the OAuth
   * flow. The `resource_metadata` field points to the OAuth Protected Resource
   * Metadata document (RFC 9470) so clients can discover the authorization
   * server automatically.
   */
  function send401(res: Response): void {
    const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(config.mcpServerUrl);
    res.setHeader(
      'WWW-Authenticate',
      `Bearer error="invalid_token", error_description="Authentication required", resource_metadata="${resourceMetadataUrl.toString()}"`
    );
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Authentication required. Please authenticate via OAuth 2.1 to use this method.',
      },
      id: null,
    });
  }

  /**
   * Middleware that conditionally requires Bearer auth or allows anonymous
   * discovery requests through to the POST / handler.
   *
   * See the decision tree in the block comment above.
   */
  const lazyAuthMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const hasAuth = Boolean(req.headers['authorization']);

    if (hasAuth) {
      // Authenticated path — delegate to the SDK's bearerAuth middleware.
      // Cast next to satisfy the SDK's RequestHandler typing which uses the
      // Express NextFunction under the hood.
      bearerAuth(req, res, next as Parameters<typeof bearerAuth>[2]);
      return;
    }

    // Unauthenticated path — check if this is a resuming anon session.
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId && findAnonSession(sessionId)) {
      // Scanner is resuming an existing anonymous session. Rate-limit applies
      // here too: without it a scanner could bypass the 30 req/min cap by
      // opening a session once and then hammering the resume path.
      discoveryRateLimiter(req, res, next);
      return;
    }

    // New request without auth. Allow only discovery-safe methods.
    if (isDiscoveryOnly(req.body)) {
      // Apply the stricter anonymous rate limiter before allowing through.
      discoveryRateLimiter(req, res, next);
      return;
    }

    // Non-discovery method without a Bearer token → 401.
    send401(res);
  };

  // -------------------------------------------------------------------------
  // POST / — Handle MCP JSON-RPC messages
  // -------------------------------------------------------------------------

  app.post('/', (req: Request, _res: Response, next: () => void) => {
    logger.debug(
      {
        sessionId: req.headers['mcp-session-id'] ?? 'new',
        auth: req.headers['authorization'] ? 'present' : 'missing',
      },
      'POST /'
    );
    next();
  }, mcpRateLimiter, lazyAuthMiddleware, async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const hasAuth = Boolean(req.headers['authorization']);

    try {
      // ------------------------------------------------------------------
      // Anonymous discovery path (NEV-1776)
      //
      // Requests that passed lazyAuthMiddleware without a Bearer token are
      // handled here. They interact with lightweight anonymous sessions
      // backed by stub clients — no user data, no side effects.
      // ------------------------------------------------------------------
      if (!hasAuth) {
        // Resume an existing anonymous session.
        const anonSession = findAnonSession(sessionId);
        if (anonSession) {
          touchSession(anonSession, res);
          await anonSession.transport.handleRequest(req, res, req.body);
          return;
        }

        // New anonymous discovery session (initialize request).
        if (!sessionId && isInitializeRequest(req.body)) {
          logger.info({ mode: OPERATION_MODE }, 'Anonymous discovery session starting');

          // ----------------------------------------------------------------
          // Anonymous server: stub clients + stub Mongo URI (no real I/O).
          //
          // Decision (NEV-1776 code review): we create ONE McpServer per
          // anonymous request but intentionally pass 'mongodb://stub' instead
          // of config.mongoUri. This is safe because:
          //
          //   1. Tool REGISTRATION is pure metadata — registerCampaignTools,
          //      registerTemplateTools, registerDeliverabilityTools only
          //      capture the URI string in their closure; they do NOT open a
          //      MongoDB connection during registration.
          //   2. Tool EXECUTION (tools/call) is blocked for anonymous sessions
          //      at the lazyAuthMiddleware level — only DISCOVERY_METHODS pass
          //      through — so the stub URI can never be used in a real query.
          //   3. Tool call logging is disabled via enableToolCallLogging: false
          //      (see createNeventServer call below). Even though 'mongodb://stub'
          //      is truthy, the logging gate in server.ts checks BOTH mongoUri
          //      AND enableToolCallLogging before creating a ToolCallLogger or
          //      calling warmUp(). This prevents background DNS/connection retries
          //      against the non-existent stub host for EVERY anonymous initialize.
          //
          // All tool groups are still registered (same count as authenticated
          // sessions) so that directory scanners see the full tool catalog.
          //
          // Note: we intentionally do NOT share a singleton anonymous server
          // across requests because the MCP SDK's StreamableHTTPServerTransport
          // cannot be safely shared between concurrent connections — it carries
          // per-session SSE state. A new transport is needed per request; the
          // server can conceptually be shared but the SDK's connect() call is
          // one-to-one with a transport, so a fresh server is the cleanest
          // approach and incurs no I/O overhead with stub clients.
          // ----------------------------------------------------------------
          const stubDataClient = new DataClient({ baseUrl: config.dataApiUrl, jwtToken: '' });
          const stubPaidMediaClient = new PaidMediaClient({ baseUrl: config.neventApiUrl, jwtToken: '' });
          const stubSessionClients = new SessionClients(
            stubDataClient,
            stubPaidMediaClient,
            config.neventApiUrl,
          );

          const anonServer = createNeventServer({
            dataClient: stubDataClient,
            neventApiUrl: config.neventApiUrl,
            // Use a stub URI so tool METADATA for campaign/template/deliverability
            // tools is registered without opening any real MongoDB connection.
            // Tool EXECUTION is blocked at middleware level for anon sessions.
            mongoUri: config.mongoUri ? 'mongodb://stub' : undefined,
            // Disable logging so no MongoClient is created for the stub URI.
            // The logging gate in server.ts requires both mongoUri truthy AND
            // enableToolCallLogging !== false; without this flag a warmUp()
            // against 'mongodb://stub' would fire on every anonymous initialize.
            enableToolCallLogging: false,
            paidMediaClient: stubPaidMediaClient,
            sessionClients: stubSessionClients,
            // No userId/getSessionId — anonymous sessions have no attribution.
          });

          // Track whether onsessioninitialized fired so we can close the
          // transport in the error path (Minor-4 fix: prevents orphaned transports
          // when handleRequest fails before a session ID is assigned).
          let sessionRegistered = false;

          const anonTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSessionId: string) => {
              sessionRegistered = true;
              logger.info({ sessionId: newSessionId, type: 'anonymous' }, 'Anonymous discovery session initialized');
              anonSessions.set(newSessionId, {
                transport: anonTransport,
                createdAt: new Date(),
                lastActivity: Date.now(),
                openResponses: 0,
              });
            },
          });

          anonTransport.onclose = () => {
            const sid = anonTransport.sessionId;
            if (sid && anonSessions.has(sid)) {
              logger.info({ sessionId: sid, type: 'anonymous' }, 'Anonymous session closed');
              anonSessions.delete(sid);
            }
          };

          await anonServer.connect(anonTransport);

          try {
            await anonTransport.handleRequest(req, res, req.body);
          } finally {
            // If handleRequest threw before onsessioninitialized fired, the
            // transport has no session ID and its onclose handler cannot clean
            // it up. We close it explicitly to release any open streams.
            if (!sessionRegistered) {
              anonTransport.close();
            }
          }
          return;
        }

        // A session id we do not know (expired or lost on restart): 404 so the
        // scanner re-initialises instead of treating the server as broken.
        if (sessionId) {
          sendSessionNotFound(res);
          return;
        }

        // Unauthenticated non-discovery request — should not reach here
        // because lazyAuthMiddleware already blocked it, but guard for safety.
        send401(res);
        return;
      }

      // ------------------------------------------------------------------
      // Authenticated path (unchanged behaviour)
      // ------------------------------------------------------------------

      // Reuse existing session transport
      const existingSession = findSession(sessionId);
      if (sessionId && existingSession) {
        if (!callerOwnsSession(req, sessionId)) {
          res.status(403).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Forbidden: session belongs to a different OAuth client' },
            id: null,
          });
          return;
        }
        touchSession(existingSession, res);
        await existingSession.transport.handleRequest(req, res, req.body);
        return;
      }

      // New initialization request — must not have a session ID
      if (!sessionId && isInitializeRequest(req.body)) {
        // ------------------------------------------------------------------
        // Per-session DataClient: authenticate as the logged-in user.
        //
        // The MCP bearer token contains the user's `sub` (userId) claim.
        // We look up the nev-api access_token stored during the OAuth flow
        // for that userId and create a DataClient with it. This means all
        // data-api calls in this session use the user's own credentials
        // instead of a shared service account token.
        //
        // Fallback: if the nev-api token is not found (e.g. the refresh
        // token has expired or was revoked), we use the MCP access token
        // itself as a best-effort fallback. The MCP access token shares the
        // same JWT claims as the nev-api token (same secret + same issuer),
        // so data-api can validate it.
        // ------------------------------------------------------------------
        let sessionDataClient: DataClient;
        let sessionPaidMediaClient: PaidMediaClient;
        let sessionUserId: string | null = null;
        let sessionHomeTenantId: string | undefined;
        let sessionClientId: string | undefined;

        try {
          const authHeader = req.headers['authorization'] ?? '';
          const bearerToken = authHeader.replace(/^Bearer\s+/i, '');
          const claims = tokenService.verifyAccessToken(bearerToken);
          sessionUserId = claims.sub;
          sessionClientId = claims.clientId;
          sessionHomeTenantId = claims.tenantId ?? undefined;

          // Use the MCP bearer token directly for data-api calls.
          // The MCP token shares the same JWT secret as the upstream API and has a 24h TTL,
          // while the upstream access_token stored during OAuth login expires in only
          // 10 minutes (short expiry by design).
          // data.nevent.es accepts both token types via the upstream API's authentication filter.
          const effectiveToken = bearerToken;

          sessionDataClient = new DataClient(
            {
              baseUrl: config.dataApiUrl,
              jwtToken: effectiveToken,
            },
            sessionHomeTenantId
          );

          // Paid media client uses the same MCP bearer token to authenticate
          // against nev-api /api/ads/* endpoints. Tenant is resolved from the JWT.
          sessionPaidMediaClient = new PaidMediaClient({
            baseUrl: config.neventApiUrl,
            jwtToken: effectiveToken,
          });

          logger.info(
            {
              userId: sessionUserId,
              homeTenant: sessionHomeTenantId ?? 'none',
              tokenType: 'mcp_bearer',
              mode: OPERATION_MODE,
            },
            'Session clients created'
          );
        } catch (tokenErr) {
          // If token verification fails at this point, the bearerAuth middleware
          // already validated it, so this should not happen in practice.
          // Fall back to creating clients without a valid token — the
          // first tool call will return a 401 from data-api.
          logger.warn({ err: tokenErr }, 'Could not extract userId from bearer token — falling back to empty token');
          sessionDataClient = new DataClient({
            baseUrl: config.dataApiUrl,
            jwtToken: '',
          });
          sessionPaidMediaClient = new PaidMediaClient({
            baseUrl: config.neventApiUrl,
            jwtToken: '',
          });
        }

        // Build SessionClients aggregate — ensures JWT rotation propagates
        // to both DataClient and PaidMediaClient atomically, and caches are
        // invalidated on tenant switch.
        const sessionClients = new SessionClients(
          sessionDataClient,
          sessionPaidMediaClient,
          config.neventApiUrl,
          sessionHomeTenantId
        );

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId: string) => {
            logger.info({ sessionId: newSessionId }, 'Session initialized');
            activeSessions.set(newSessionId, {
              transport,
              dataClient: sessionDataClient,
              createdAt: new Date(),
              lastActivity: Date.now(),
              openResponses: 0,
              clientId: sessionClientId,
            });
          },
        });

        // Clean up session on transport close
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && activeSessions.has(sid)) {
            logger.info({ sessionId: sid }, 'Session closed');
            activeSessions.delete(sid);
          }
        };

        // Create a fresh MCP server for this session using the per-session SessionClients.
        // Pass userId and a lazy getSessionId getter so the tool call logger can
        // attribute logs to the correct user and session.
        // getSessionId is lazy because transport.sessionId is only assigned after
        // the first initialize request is processed.
        const toolFilter = await resolveToolFilter(sessionClientId);
        if (toolFilter) {
          logger.info({ clientId: sessionClientId, userId: sessionUserId }, 'Session restricted to read-only tools');
        }
        const mcpServer = createNeventServer({
          dataClient: sessionDataClient,
          neventApiUrl: config.neventApiUrl,
          mongoUri: config.mongoUri,
          paidMediaClient: sessionPaidMediaClient,
          sessionClients,
          toolFilter,
          ...(writeLimiter && sessionUserId
            ? { writeRateLimit: { limiter: writeLimiter, key: writeLimitKey(sessionHomeTenantId ?? '', sessionUserId) } }
            : {}),
          userId: sessionUserId ?? undefined,
          getSessionId: () => transport.sessionId ?? null,
        });
        await mcpServer.connect(transport);

        // Handle the initialization request
        await transport.handleRequest(req, res, req.body);
        return;
      }

      // A session id the server does not know (expired, terminated, or lost in
      // a restart/deploy): 404 per the streamable HTTP spec so the client
      // re-initialises.
      if (sessionId) {
        sendSessionNotFound(res);
        return;
      }

      // Malformed request: no session id and not an initialize request
      res.status(400).json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Bad Request: Mcp-Session-Id header required (or send an initialize request to start a session)',
        },
        id: null,
      });
    } catch (err) {
      logger.error({ err }, 'Error handling POST /');
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  // -------------------------------------------------------------------------
  // GET / — SSE stream for server-initiated messages
  // -------------------------------------------------------------------------

  // A browser or a crawler hitting `https://mcp.nevent.ai/` is not opening an
  // SSE stream: it has no `Mcp-Session-Id` and does not ask for
  // `text/event-stream`. Those requests used to get a 401 (or a 400 once
  // authenticated), which is what made the host look dead to agent-readiness
  // scanners. Serve the public landing page instead — as Markdown when the
  // client asks for it, HTML otherwise. Requests that look like MCP traffic
  // fall through to the SSE handler untouched.
  app.get('/', (req: Request, res: Response, next: NextFunction): void => {
    const accept = (req.headers.accept ?? '').toLowerCase();
    if (req.headers['mcp-session-id'] || accept.includes('text/event-stream')) {
      next();
      return;
    }

    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Vary', 'Accept');

    if (accept.includes('text/markdown')) {
      res.type('text/markdown').send(landingMarkdown);
      return;
    }

    res.type('text/html').send(landingHtml);
  });

  app.get('/', mcpRateLimiter, bearerAuth, async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (!sessionId) {
      res.status(400).send('Missing Mcp-Session-Id header');
      return;
    }
    const session = findSession(sessionId);
    if (!session) {
      sendSessionNotFound(res);
      return;
    }

    if (!callerOwnsSession(req, sessionId)) {
      res.status(403).send('Session belongs to a different OAuth client');
      return;
    }

    touchSession(session, res);
    const lastEventId = req.headers['last-event-id'];
    if (lastEventId) {
      logger.debug({ sessionId, lastEventId }, 'SSE resume');
    }

    try {
      await session.transport.handleRequest(req, res);
    } catch (err) {
      logger.error({ err }, 'Error handling GET /');
      if (!res.headersSent) {
        res.status(500).send('Internal server error');
      }
    }
  });

  // -------------------------------------------------------------------------
  // DELETE / — Session termination
  // -------------------------------------------------------------------------

  app.delete('/', mcpRateLimiter, bearerAuth, async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (!sessionId) {
      res.status(400).send('Missing Mcp-Session-Id header');
      return;
    }
    const session = findSession(sessionId);
    if (!session) {
      sendSessionNotFound(res);
      return;
    }

    if (!callerOwnsSession(req, sessionId)) {
      res.status(403).send('Session belongs to a different OAuth client');
      return;
    }

    logger.info({ sessionId }, 'Session termination requested');

    try {
      await session.transport.handleRequest(req, res);
    } catch (err) {
      logger.error({ err }, 'Error handling DELETE /');
      if (!res.headersSent) {
        res.status(500).send('Error processing session termination');
      }
    }
  });

  // Health check is registered at the top of the middleware stack (before rate limiters).

  // -------------------------------------------------------------------------
  // Idle session sweep
  // -------------------------------------------------------------------------

  /**
   * Periodic sweep for sessions that were not closed via the transport
   * `onclose` event (clients that vanished without DELETE /). A session is
   * swept once it has been IDLE longer than `sessionIdleTtlMs` (default 30
   * minutes since its LAST request); anonymous discovery sessions use the
   * shorter `ANON_SESSION_IDLE_TTL_MS`. Expiry is also enforced on access
   * (`findSession`), so the sweep only bounds memory.
   */
  const cleanupInterval = setInterval(() => {
    const now = Date.now();

    let swept = 0;
    for (const [sid, session] of [...activeSessions]) {
      if (isSessionExpired(session, now, sessionIdleTtlMs)) {
        dropSession(sid, 'idle-expired');
        swept++;
      }
    }
    if (swept > 0) {
      logger.info({ count: swept }, 'Idle sessions cleaned up');
    }

    let sweptAnon = 0;
    for (const [sid, session] of [...anonSessions]) {
      if (isSessionExpired(session, now, ANON_SESSION_IDLE_TTL_MS)) {
        logger.info({ sessionId: sid, type: 'anonymous' }, 'Cleaning up idle anonymous session');
        anonSessions.delete(sid);
        session.transport.close().catch(() => {
          // Ignore errors during cleanup
        });
        sweptAnon++;
      }
    }
    if (sweptAnon > 0) {
      logger.info({ count: sweptAnon }, 'Idle anonymous sessions cleaned up');
    }
  }, config.sessionSweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS);

  // Prevent the interval from keeping the process alive on graceful shutdown
  cleanupInterval.unref();

  // -------------------------------------------------------------------------
  // Shutdown function (returned to caller — NOT registered as signal handler)
  // -------------------------------------------------------------------------

  const shutdown = async (): Promise<void> => {
    logger.info('Shutting down HTTP transport...');
    clearInterval(cleanupInterval);
    stopWritePurge?.();

    // Close all authenticated sessions.
    await Promise.allSettled(
      [...activeSessions].map(async ([sid, session]) => {
        try {
          await session.transport.close();
          activeSessions.delete(sid);
        } catch (err) {
          logger.error({ err, sessionId: sid }, 'Error closing session during shutdown');
        }
      })
    );

    // Close all anonymous discovery sessions.
    await Promise.allSettled(
      [...anonSessions].map(async ([sid, session]) => {
        try {
          await session.transport.close();
          anonSessions.delete(sid);
        } catch (err) {
          logger.warn({ err, sessionId: sid }, 'Error closing anonymous session during shutdown');
        }
      })
    );

    await stores.mongoClient.close();
    logger.info('HTTP transport shutdown complete');
  };

  return { app, shutdown };
}
