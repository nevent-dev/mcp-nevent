/**
 * Preview confirmation token of the three DELETE-class send tools
 * (`nevent_send_push`, `nevent_resend_sms`, `nevent_submit_whatsapp_template`).
 *
 * ## Why
 *
 * A plain `confirmed: true` is stateless and unbound: a model can set it on the very first call (the user
 * never saw a preview), and nothing ties the consent to the audience or the content the user was shown.
 * The token closes both gaps: the preview (a call without `confirmed`) returns a `confirmation_token`,
 * and the executing call must send `confirmed: true` AND that token. The server recomputes the token over
 * the CURRENT parameters and the CURRENT facts it re-reads (audience size, count of SMS, template content)
 * and refuses on any difference, answering a fresh preview with a new token.
 *
 * ## Design
 *
 *  - Stateless: `v1.<issued-at base36>.<HMAC-SHA256 base64url>`. Nothing is kept in memory, so it does not
 *    matter which task / process receives the preview and which one the execution (sessions are in memory
 *    and may live on any task).
 *  - The MAC covers: tenant, user (session subject), tool name, canonical parameters, the preview facts and
 *    the issued-at. Changing any of them, or using the token from another user / tenant / tool, fails.
 *  - TTL: {@link CONFIRMATION_TTL_MS} (10 minutes), checked against the issued-at inside the token.
 *  - Key: derived (HKDF-SHA256) from `MCP_CONFIRMATION_SECRET` when set, else from `MCP_JWT_SECRET` (always
 *    set in the production HTTP deployment, shared by every task). With neither (stdio, local), a random
 *    per-process key is used: a token minted by another process is then simply refused and a fresh
 *    preview is shown (fail safe, never fail open).
 *  - The token is never logged (the audit lines carry ids only) and is not a credential: it grants nothing
 *    without the session's own bearer token.
 *
 * @module tools/confirmation-token
 */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DataClient } from '../clients/data-client.js';
import { getToolCallLogFields } from '../call-context.js';
import { logger } from '../logger.js';

/** How long a preview token stays valid. */
export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/** Tolerated clock difference when a token appears to be issued in the future. */
const CLOCK_SKEW_MS = 30_000;

const TOKEN_VERSION = 'v1';
const KEY_INFO = 'mcp-nevent/confirmation-token/v1';

let cachedKey: Buffer | undefined;

/** Reset the cached key (tests change the environment between cases). */
export function resetConfirmationKeyForTests(): void {
  cachedKey = undefined;
}

/** The signing key; see the module comment for the source order. */
function signingKey(): Buffer {
  if (cachedKey) return cachedKey;
  const dedicated = process.env['MCP_CONFIRMATION_SECRET'];
  const shared = process.env['MCP_JWT_SECRET'];
  const secret = dedicated && dedicated.length >= 16 ? dedicated : shared && shared.length > 0 ? shared : undefined;
  if (secret !== undefined) {
    cachedKey = Buffer.from(hkdfSync('sha256', secret, 'mcp-nevent', KEY_INFO, 32));
  } else {
    cachedKey = randomBytes(32);
    logger.warn(
      'No MCP_CONFIRMATION_SECRET / MCP_JWT_SECRET: confirmation tokens use a per-process key (a preview and its confirmation must reach the same process).'
    );
  }
  return cachedKey;
}

/** JSON with sorted keys and no `undefined`, so the same data always serialises to the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** SHA-256 (hex) of the canonical JSON of `value`: a fingerprint of content too long to put in the MAC input twice. */
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** What a token is bound to. */
export interface ConfirmationBinding {
  tenantId: string;
  subject: string;
  tool: string;
  /** The parameters of the action, without `confirmed` / `confirmation_token`. */
  params: Record<string, unknown>;
  /** What was read just before issuing / checking (audience size, counts, template fingerprint). */
  facts: Record<string, unknown>;
}

function mac(binding: ConfirmationBinding, issuedAtMs: number): Buffer {
  const payload = canonicalJson({
    v: TOKEN_VERSION,
    iat: issuedAtMs,
    tenant: binding.tenantId,
    sub: binding.subject,
    tool: binding.tool,
    params: binding.params,
    facts: binding.facts,
  });
  return createHmac('sha256', signingKey()).update(payload).digest();
}

/** Mint a token bound to `binding`. */
export function issueConfirmationToken(binding: ConfirmationBinding, now: number = Date.now()): string {
  return `${TOKEN_VERSION}.${now.toString(36)}.${mac(binding, now).toString('base64url')}`;
}

/** Why a token was not accepted. */
export type ConfirmationRefusal = 'missing' | 'malformed' | 'expired' | 'mismatch';

/**
 * Check `token` against the CURRENT binding.
 *
 * @returns `null` when it is valid, otherwise the reason.
 */
export function checkConfirmationToken(token: string | undefined, binding: ConfirmationBinding, now: number = Date.now()): ConfirmationRefusal | null {
  if (token === undefined || token === '') return 'missing';
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return 'malformed';
  const issuedAt = Number.parseInt(parts[1]!, 36);
  if (!Number.isFinite(issuedAt) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2]!)) return 'malformed';
  if (issuedAt > now + CLOCK_SKEW_MS) return 'malformed';
  const given = Buffer.from(parts[2]!, 'base64url');
  const expected = mac(binding, issuedAt);
  // Compare the MAC first: a forged issued-at must not be told apart from a wrong token.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'mismatch';
  if (now - issuedAt > CONFIRMATION_TTL_MS) return 'expired';
  return null;
}

/** Unverified `sub` / `tenantId` claims of the session's own bearer token (only used to bind the MAC, never to authorise). */
function jwtClaims(token: string | undefined): { sub?: string; tenantId?: string } {
  if (!token) return {};
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
    return {
      ...(typeof payload['sub'] === 'string' ? { sub: payload['sub'] } : {}),
      ...(typeof payload['tenantId'] === 'string' ? { tenantId: payload['tenantId'] } : {}),
    };
  } catch {
    return {};
  }
}

/** Tenant and user the call acts for: the call context first, then the session client and its JWT claims. */
export function confirmationIdentity(dataClient: DataClient): { tenantId: string; subject: string } {
  const fields = getToolCallLogFields();
  const claims = jwtClaims(dataClient.getJwtToken());
  return {
    tenantId: fields.tenantId ?? dataClient.activeTenantId ?? claims.tenantId ?? '',
    subject: fields.userId ?? claims.sub ?? '',
  };
}

/** Outcome of {@link evaluateConfirmation}. */
export type ConfirmationDecision =
  | { status: 'execute'; token: string }
  | { status: 'preview'; token: string; notice?: string };

const REFUSAL_NOTICE: Record<ConfirmationRefusal, string> = {
  missing: 'confirmed=true was sent without a confirmation_token from a preview, so the user may not have seen this exact action.',
  malformed: 'The confirmation_token is not valid.',
  expired: `The confirmation_token expired (it is valid for ${CONFIRMATION_TTL_MS / 60000} minutes).`,
  mismatch:
    'The confirmation_token does not match: the parameters, the audience / counts / template content read now, the user or the tool differ from the preview the user agreed to (or the preview came from another server process).',
};

/**
 * Decide whether an action may run.
 *
 *  - without `confirmed: true` it is a preview: a fresh token over the current facts is returned;
 *  - with `confirmed: true` the token must be present, fresh and match the CURRENT parameters and facts,
 *    otherwise the answer is again a preview (with the reason) and a new token for what is true now.
 */
export function evaluateConfirmation(input: {
  dataClient: DataClient;
  tool: string;
  params: Record<string, unknown>;
  facts: Record<string, unknown>;
  confirmed: boolean | undefined;
  confirmationToken: string | undefined;
}): ConfirmationDecision {
  const identity = confirmationIdentity(input.dataClient);
  const binding: ConfirmationBinding = { ...identity, tool: input.tool, params: input.params, facts: input.facts };
  if (input.confirmed !== true) return { status: 'preview', token: issueConfirmationToken(binding) };
  const refusal = checkConfirmationToken(input.confirmationToken, binding);
  if (refusal === null) return { status: 'execute', token: input.confirmationToken! };
  return { status: 'preview', token: issueConfirmationToken(binding), notice: REFUSAL_NOTICE[refusal] };
}

/** Idempotency key derived from the confirmation token: the same token always yields the same key. */
export function idempotencyKeyFromToken(token: string): string {
  return `mcp-${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
}
