/**
 * Origin allowlist for the OAuth HTTP transport.
 *
 * The MCP streamable HTTP spec requires servers to validate the `Origin`
 * header so a web page the user happens to have open cannot drive the server
 * from their browser. The rule implemented here:
 *
 * - A request WITHOUT an `Origin` header is never rejected. Server-to-server
 *   callers (the claude.ai and ChatGPT backends, nev-helpbot, CLI clients) do
 *   not send one, and a browser always does on cross-origin and POST requests.
 * - A request WITH an `Origin` header is allowed only when the origin is in the
 *   allowlist; otherwise the transport answers `403`.
 *
 * The allowlist is `MCP_ALLOWED_ORIGINS` (comma separated) when set, otherwise
 * {@link DEFAULT_ALLOWED_ORIGINS}. The server's own origin is always allowed
 * (the login page posts its form back to the same origin) and `localhost` /
 * `127.0.0.1` are allowed when `NODE_ENV` is not `production`.
 *
 * Entry syntax: an exact origin (`https://claude.ai`), a single-host wildcard
 * subdomain (`https://*.claude.ai`, matches any subdomain depth but not the
 * bare apex), or `*` to disable the check explicitly.
 *
 * @module transports/origin-policy
 */

/** Env var with the comma separated origin allowlist. */
export const ALLOWED_ORIGINS_ENV = 'MCP_ALLOWED_ORIGINS';

/**
 * Browser origins that legitimately talk to this server when no
 * `MCP_ALLOWED_ORIGINS` is configured: the hosts of the supported MCP clients.
 */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = Object.freeze([
  'https://claude.ai',
  'https://claude.com',
  'https://chatgpt.com',
  'https://chat.openai.com',
]);

const LOCAL_DEV_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

/** Inputs for {@link buildOriginPolicy}. */
export interface OriginPolicyOptions {
  /** Raw `MCP_ALLOWED_ORIGINS` value (comma separated). Unset/blank uses the defaults. */
  rawAllowedOrigins?: string | undefined;
  /** Public URL of this server; its origin is always allowed. */
  serverUrl: URL;
  /** `NODE_ENV`; localhost origins are allowed unless it is `production`. */
  nodeEnv?: string | undefined;
}

/** Compiled origin check. */
export interface OriginPolicy {
  /** `true` when every origin is allowed (`MCP_ALLOWED_ORIGINS=*`). */
  readonly allowAll: boolean;
  /** Normalised exact origins (own origin included), for logging. */
  readonly exactOrigins: readonly string[];
  /** Wildcard-subdomain entries, for logging. */
  readonly wildcardOrigins: readonly string[];
  /** Whether a request carrying this `Origin` header value may proceed. */
  isAllowed(origin: string): boolean;
}

/** Lower-cases and drops trailing slashes so `https://Claude.ai/` equals `https://claude.ai`. */
function normalize(origin: string): string {
  let o = origin.trim().toLowerCase();
  while (o.endsWith('/')) o = o.slice(0, -1);
  return o;
}

/** A wildcard-subdomain entry such as `https://*.example.com`. */
interface WildcardEntry {
  entry: string;
  protocol: 'http:' | 'https:';
  /** Host suffix without the leading `*.`, e.g. `example.com`. */
  suffix: string;
}

/** Parses `https://*.example.com`; `undefined` when `entry` is not a wildcard entry. */
function parseWildcard(entry: string): WildcardEntry | undefined {
  for (const scheme of ['https', 'http'] as const) {
    const prefix = `${scheme}://*.`;
    if (!entry.startsWith(prefix)) continue;
    const suffix = entry.slice(prefix.length);
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(suffix) || suffix.includes('..')) return undefined;
    return { entry, protocol: `${scheme}:`, suffix };
  }
  return undefined;
}

/** `true` when `origin` is a bare origin whose host is a (sub)domain of the wildcard's suffix. */
function matchesWildcard(origin: string, w: WildcardEntry): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  // `url.origin === origin` rejects paths, credentials and anything else but scheme://host[:port].
  return url.origin === origin && url.protocol === w.protocol && url.hostname.endsWith(`.${w.suffix}`);
}

/**
 * Builds the origin policy from the environment.
 *
 * @param opts - Raw env value, server URL and `NODE_ENV`.
 * @returns A compiled {@link OriginPolicy}.
 */
export function buildOriginPolicy(opts: OriginPolicyOptions): OriginPolicy {
  const configured = (opts.rawAllowedOrigins ?? '')
    .split(',')
    .map(normalize)
    .filter(Boolean);
  const entries = configured.length > 0 ? configured : DEFAULT_ALLOWED_ORIGINS.map(normalize);
  const allowAll = entries.includes('*');
  const allowLocalhost = opts.nodeEnv !== 'production';
  const ownOrigin = normalize(opts.serverUrl.origin);

  const exact = new Set<string>([ownOrigin]);
  const wildcards: WildcardEntry[] = [];
  for (const entry of entries) {
    if (entry === '*') continue;
    const wildcard = parseWildcard(entry);
    if (wildcard) wildcards.push(wildcard);
    else exact.add(entry);
  }

  return {
    allowAll,
    exactOrigins: [...exact],
    wildcardOrigins: wildcards.map((w) => w.entry),
    isAllowed(origin: string): boolean {
      if (allowAll) return true;
      const o = normalize(origin);
      if (exact.has(o)) return true;
      if (wildcards.some((w) => matchesWildcard(o, w))) return true;
      return allowLocalhost && LOCAL_DEV_ORIGIN.test(o);
    },
  };
}
