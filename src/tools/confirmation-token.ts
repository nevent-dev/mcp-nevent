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
 *  - Stateless verification: `v1.<issued-at base36>.<HMAC-SHA256 base64url>`. Verifying a token needs no
 *    memory, so it does not matter which task / process receives the preview and which one the execution
 *    (sessions are in memory and may live on any task). The phase 3 and phase 4 tools rely on that alone: their
 *    facts change on execution (audience size, SMS count, template content), so a replay is refused by the facts.
 *  - Single use, best effort (phase 5 tools only): a token is also CLAIMED when the action starts
 *    ({@link claimConfirmationToken}), in a bounded map per process. A replay of the same confirmed call on the
 *    same process is refused (`confirmation_already_used`); one that reaches another task is not detected there,
 *    which is why it is a second barrier, never the only one: the facts still change for actions that change
 *    state. The map holds {@link MAX_USED_TOKENS} entries at most (oldest evicted first) and entries expire with the TTL.
 *  - The MAC covers: tenant, user (session subject), tool name, canonical parameters, the preview facts and
 *    the issued-at. Changing any of them, or using the token from another user / tenant / tool, fails.
 *  - TTL: {@link CONFIRMATION_TTL_MS} (10 minutes), checked against the issued-at inside the token.
 *  - Key: derived (HKDF-SHA256) from `MCP_CONFIRMATION_SECRET` when set, else from `MCP_JWT_SECRET` (always
 *    set in the production HTTP deployment, shared by every task). With neither (stdio, local), a random
 *    per-process key is used: a token minted by another process is then simply refused and a fresh
 *    preview is shown (fail safe, never fail open).
 *  - The token is never logged (the audit lines carry ids only; `confirmation_token` is redacted in the
 *    tool-call log) and is not a credential: it grants nothing without the session's own bearer token.
 *  - Canonical: a token has exactly one valid spelling (issued-at in canonical base36, MAC in canonical
 *    base64url, optional hint in canonical base36). Anything else is `malformed`, so a string cannot be
 *    altered into a different string that still validates. The push Idempotency-Key is derived from the
 *    verified MAC bytes, never from the raw string.
 *  - Fail closed: without a tenant AND a user (session subject) there is nothing to bind to, so no token is
 *    issued and nothing is sent ({@link evaluateConfirmation} answers `refused`).
 *
 * ## What the token proves, and what it does not
 *
 * It proves that a preview of THIS exact action (parameters, audience / counts / template content) was
 * produced for THIS user and organization in the last 10 minutes and that nothing changed since. It does
 * NOT prove that the human agreed: the token travels through the model, which can read it from the preview
 * and send it back without ever showing the preview to the person. The real fix is MCP elicitation (the
 * server asks the client to prompt the user directly), future work tracked in
 * docs/mcp-best-practices-review-2026-12.md item 10.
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

/** Minimum length of `MCP_CONFIRMATION_SECRET` to be used. */
const MIN_DEDICATED_SECRET_LENGTH = 16;
/** Length below which a derived `MCP_JWT_SECRET` triggers a warning. */
const MIN_SHARED_SECRET_LENGTH = 32;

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
  const dedicatedUsable = dedicated !== undefined && dedicated.length >= MIN_DEDICATED_SECRET_LENGTH;
  if (dedicated !== undefined && dedicated !== '' && !dedicatedUsable) {
    logger.warn(
      `MCP_CONFIRMATION_SECRET is shorter than ${MIN_DEDICATED_SECRET_LENGTH} characters and is ignored: the confirmation token key falls back to MCP_JWT_SECRET (or a per-process key).`
    );
  }
  const secret = dedicatedUsable ? dedicated : shared && shared.length > 0 ? shared : undefined;
  if (secret !== undefined && secret === shared && shared.length < MIN_SHARED_SECRET_LENGTH) {
    logger.warn(
      `MCP_JWT_SECRET is shorter than ${MIN_SHARED_SECRET_LENGTH} characters and it is the source of the confirmation token key: use a longer secret or set MCP_CONFIRMATION_SECRET.`
    );
  }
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

/**
 * Optional headline number of the preview (audience size, SMS count), carried in the token and covered by
 * the MAC so that a refusal can say "was X, now Y". `fact` names the entry of `facts` that holds it.
 */
export interface ConfirmationChange {
  fact: string;
  /** Sentence for the refusal notice, given the previewed and the current value. */
  describe: (from: number, to: number) => string;
}

function mac(binding: ConfirmationBinding, issuedAtMs: number, hint?: number): Buffer {
  const payload = canonicalJson({
    v: TOKEN_VERSION,
    iat: issuedAtMs,
    ...(hint !== undefined ? { hint } : {}),
    tenant: binding.tenantId,
    sub: binding.subject,
    tool: binding.tool,
    params: binding.params,
    facts: binding.facts,
  });
  return createHmac('sha256', signingKey()).update(payload).digest();
}

/** A non-negative safe integer that can be a token hint. */
function asHint(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Mint a token bound to `binding`.
 *
 * @param hintFact - Name of the numeric entry of `binding.facts` to carry in the token (see {@link ConfirmationChange}).
 */
export function issueConfirmationToken(binding: ConfirmationBinding, now: number = Date.now(), hintFact?: string): string {
  const hint = hintFact !== undefined ? asHint(binding.facts[hintFact]) : undefined;
  const base = `${TOKEN_VERSION}.${now.toString(36)}.${mac(binding, now, hint).toString('base64url')}`;
  return hint !== undefined ? `${base}.${hint.toString(36)}` : base;
}

/** A canonical base36 number: lower-case digits, no leading zeros, a safe integer. `undefined` otherwise. */
function parseCanonicalBase36(text: string): number | undefined {
  if (!/^[0-9a-z]+$/.test(text)) return undefined;
  const value = Number.parseInt(text, 36);
  return Number.isSafeInteger(value) && value.toString(36) === text ? value : undefined;
}

/** The parts of a token that has exactly one valid spelling, or `undefined` when the string is not canonical. */
function parseCanonicalToken(token: string): { issuedAt: number; mac: Buffer; hint?: number } | undefined {
  const parts = token.split('.');
  if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== TOKEN_VERSION) return undefined;
  const issuedAt = parseCanonicalBase36(parts[1]!);
  if (issuedAt === undefined) return undefined;
  const encoded = parts[2]!;
  // 32 bytes = 43 base64url characters; the last one has 2 unused low bits that a decoder silently drops.
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== encoded) return undefined;
  if (parts.length === 3) return { issuedAt, mac: bytes };
  const hint = parseCanonicalBase36(parts[3]!);
  return hint === undefined ? undefined : { issuedAt, mac: bytes, hint };
}

/** Why a token was not accepted. */
export type ConfirmationRefusal = 'missing' | 'malformed' | 'expired' | 'mismatch';

/** Result of verifying a token: the verified MAC bytes, or the reason. */
type Verification =
  | { refusal: ConfirmationRefusal; hint?: number; issuedAt?: number; given?: Buffer }
  | { refusal: null; mac: Buffer };

function verify(token: string | undefined, binding: ConfirmationBinding, now: number): Verification {
  if (token === undefined || token === '') return { refusal: 'missing' };
  const parsed = parseCanonicalToken(token);
  if (parsed === undefined) return { refusal: 'malformed' };
  if (parsed.issuedAt > now + CLOCK_SKEW_MS) return { refusal: 'malformed' };
  const expected = mac(binding, parsed.issuedAt, parsed.hint);
  // Compare the MAC first: a forged issued-at must not be told apart from a wrong token.
  if (!timingSafeEqual(parsed.mac, expected)) {
    return { refusal: 'mismatch', issuedAt: parsed.issuedAt, given: parsed.mac, ...(parsed.hint !== undefined ? { hint: parsed.hint } : {}) };
  }
  if (now - parsed.issuedAt > CONFIRMATION_TTL_MS) return { refusal: 'expired' };
  return { refusal: null, mac: expected };
}

/**
 * Check `token` against the CURRENT binding.
 *
 * @returns `null` when it is valid, otherwise the reason.
 */
export function checkConfirmationToken(token: string | undefined, binding: ConfirmationBinding, now: number = Date.now()): ConfirmationRefusal | null {
  return verify(token, binding, now).refusal;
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
  | { status: 'execute'; token: string; idempotencyKey: string }
  | { status: 'preview'; token: string; notice?: string }
  | { status: 'refused'; code: string; message: string };

const REFUSAL_NOTICE: Record<ConfirmationRefusal, string> = {
  missing: 'confirmed=true was sent without a confirmation_token from a preview, so the user may not have seen this exact action.',
  malformed: 'The confirmation_token is not valid.',
  expired: `The confirmation_token expired (it is valid for ${CONFIRMATION_TTL_MS / 60000} minutes).`,
  mismatch:
    'The confirmation_token does not match: the parameters, the audience / counts / template content read now, the user or the tool differ from the preview the user agreed to (or the preview came from another server process).',
};

/** Idempotency key derived from the verified MAC bytes: the same canonical token always yields the same key. */
function idempotencyKeyFromMac(macBytes: Buffer): string {
  return `mcp-${createHash('sha256').update(macBytes).digest('hex').slice(0, 32)}`;
}

/**
 * Notice for a token that did not match. When the only difference from the preview is the headline number
 * (the MAC verifies with the previewed value substituted for the current one), say so with both values.
 */
function mismatchNotice(verification: Extract<Verification, { refusal: ConfirmationRefusal }>, binding: ConfirmationBinding, change: ConfirmationChange | undefined): string {
  if (change !== undefined && verification.hint !== undefined && verification.issuedAt !== undefined && verification.given !== undefined) {
    const current = asHint(binding.facts[change.fact]);
    if (current !== undefined && current !== verification.hint) {
      const previewed = mac({ ...binding, facts: { ...binding.facts, [change.fact]: verification.hint } }, verification.issuedAt, verification.hint);
      if (timingSafeEqual(previewed, verification.given)) {
        return `NOT SENT: ${change.describe(verification.hint, current)} since the preview the user agreed to. Show the user the new preview and ask again.`;
      }
    }
  }
  return REFUSAL_NOTICE.mismatch;
}

/**
 * Decide whether an action may run.
 *
 *  - without a tenant AND a user to bind to the answer is `refused` (fail closed, preview included);
 *  - without `confirmed: true` it is a preview: a fresh token over the current facts is returned;
 *  - with `confirmed: true` the token must be present, canonical, fresh and match the CURRENT parameters and
 *    facts, otherwise the answer is again a preview (with the reason) and a new token for what is true now.
 */
export function evaluateConfirmation(input: {
  dataClient: DataClient;
  tool: string;
  params: Record<string, unknown>;
  facts: Record<string, unknown>;
  confirmed: boolean | undefined;
  confirmationToken: string | undefined;
  /** Headline number to carry in the token so a changed audience / count is reported as "X -> Y". */
  change?: ConfirmationChange;
}): ConfirmationDecision {
  const identity = confirmationIdentity(input.dataClient);
  if (identity.tenantId === '' || identity.subject === '') {
    return {
      status: 'refused',
      code: 'confirmation_identity_unavailable',
      message:
        'NOTHING WAS SENT. The organization or the user of this session could not be identified, so the action cannot be bound to a confirmation. Sign in again (or switch to an organization) and retry.',
    };
  }
  const binding: ConfirmationBinding = { ...identity, tool: input.tool, params: input.params, facts: input.facts };
  const fresh = (): string => issueConfirmationToken(binding, Date.now(), input.change?.fact);
  if (input.confirmed !== true) return { status: 'preview', token: fresh() };
  const verification = verify(input.confirmationToken, binding, Date.now());
  if (verification.refusal === null) {
    return { status: 'execute', token: input.confirmationToken!, idempotencyKey: idempotencyKeyFromMac(verification.mac) };
  }
  const notice = verification.refusal === 'mismatch' ? mismatchNotice(verification, binding, input.change) : REFUSAL_NOTICE[verification.refusal];
  return { status: 'preview', token: fresh(), notice };
}

/**
 * Idempotency key of a canonical token (same value `evaluateConfirmation` returns on `execute`).
 * Derived from the decoded MAC bytes, so non-canonical spellings of the same token never reach it:
 * they throw.
 */
export function idempotencyKeyFromToken(token: string): string {
  const parsed = parseCanonicalToken(token);
  if (parsed === undefined) throw new Error('Not a canonical confirmation token');
  return idempotencyKeyFromMac(parsed.mac);
}

// ---------------------------------------------------------------------------
// Single use (best effort, per process; phase 5 tools)
// ---------------------------------------------------------------------------

/** Most used tokens remembered at once; past it the oldest claim is forgotten (it is a replay guard, not a ledger). */
export const MAX_USED_TOKENS = 10_000;

/** Tokens already used by an action in this process, with the instant they stop being valid anyway (insertion order = oldest first). */
const usedTokens = new Map<string, number>();

/** Forget the used tokens (tests). */
export function resetUsedConfirmationTokensForTests(): void {
  usedTokens.clear();
}

/** Number of tokens currently remembered (tests). */
export function usedConfirmationTokenCountForTests(): number {
  return usedTokens.size;
}

/**
 * Claim a verified token for ONE execution. Returns `false` when this process already executed an action
 * with it (a replay of the same confirmed call within the 10 minutes would otherwise repeat an action
 * whose facts do not change, such as a reply). Best effort: the memory is per process, so a replay that
 * reaches another task is not detected there; actions with a state that changes on execution (balance,
 * audience size, link state) are protected by their facts as well.
 *
 * @param token - The token of a decision with `status: 'execute'`.
 */
export function claimConfirmationToken(token: string, now: number = Date.now()): boolean {
  for (const [key, expiresAt] of usedTokens) if (expiresAt <= now) usedTokens.delete(key);
  if (usedTokens.has(token)) return false;
  while (usedTokens.size >= MAX_USED_TOKENS) {
    const oldest = usedTokens.keys().next();
    if (oldest.done) break;
    usedTokens.delete(oldest.value);
  }
  usedTokens.set(token, now + CONFIRMATION_TTL_MS + CLOCK_SKEW_MS);
  return true;
}

/** The refusal an action answers when its token was already used. */
export const TOKEN_ALREADY_USED_MESSAGE =
  'Este código ya se usó. Un intento anterior puede haberse completado: comprueba antes de volver a empezar.';
