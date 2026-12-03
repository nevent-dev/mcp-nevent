/**
 * Session lifetime policy for the OAuth HTTP transport.
 *
 * MCP sessions live in memory. A session is closed after it has been IDLE for
 * the configured TTL (measured from its last request, not from its creation),
 * so a conversation that keeps working is never cut off. A request carrying an
 * unknown or expired session id is answered with HTTP 404 so a compliant
 * client re-initialises instead of treating the connector as broken.
 *
 * @module transports/session-policy
 */

/** Env var with the idle TTL of an authenticated session, in minutes. */
export const SESSION_IDLE_TTL_ENV = 'MCP_SESSION_IDLE_TTL_MINUTES';
/** Default idle TTL of an authenticated session. */
export const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
/** Idle TTL of an anonymous discovery session (holds no credentials or data). */
export const ANON_SESSION_IDLE_TTL_MS = 5 * 60 * 1000;
/** How often idle sessions are swept. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

const MAX_TTL_MINUTES = 24 * 60;

/**
 * Parses `MCP_SESSION_IDLE_TTL_MINUTES` into milliseconds.
 *
 * Blank, non-numeric, non-positive or absurd (> 24 h) values fall back to the
 * 30 minute default rather than failing startup. Decimals are accepted.
 */
export function parseSessionIdleTtlMs(raw: string | undefined): number {
  const value = (raw ?? '').trim();
  if (value === '') return DEFAULT_SESSION_IDLE_TTL_MS;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_TTL_MINUTES) {
    return DEFAULT_SESSION_IDLE_TTL_MS;
  }
  return Math.round(minutes * 60 * 1000);
}

/** `true` when a session last used at `lastActivity` has been idle longer than `ttlMs`. */
export function isIdleExpired(lastActivity: number, now: number, ttlMs: number): boolean {
  return now - lastActivity > ttlMs;
}

/**
 * `true` when a session should be dropped: it has no open response (SSE stream,
 * in-flight tool call) AND has been idle longer than `ttlMs`.
 */
export function isSessionExpired(
  session: { lastActivity: number; openResponses: number },
  now: number,
  ttlMs: number
): boolean {
  return session.openResponses === 0 && isIdleExpired(session.lastActivity, now, ttlMs);
}
