/**
 * Shared helper utilities for MCP tool handlers.
 *
 * Centralises the response-builder and error-mapping functions that would
 * otherwise be duplicated across every tool file.  Import from here instead
 * of re-declaring locally.
 *
 * @module tools/helpers
 */

import { NeventApiError } from '../clients/base-client.js';
import { isOperationAllowed, getOperationDeniedMessage } from '../config/operation-mode.js';
import type { NeventErrorEnvelope } from '../types/common.js';
import { guidanceForCode, appendPermissionGuidance } from '../clients/permission-guidance.js';

// ---------------------------------------------------------------------------
// MCP response builders
// ---------------------------------------------------------------------------

/** Env var with the max characters of a successful tool response (`0` disables the cap). */
export const MAX_RESPONSE_CHARS_ENV = 'MCP_MAX_RESPONSE_CHARS';
/** Default cap: roughly 20k tokens (80k chars), enough for any normal list/detail answer. */
export const DEFAULT_MAX_RESPONSE_CHARS = 80_000;
/** Cap for tools whose whole purpose is returning one large document (a template). */
export const DOCUMENT_MAX_RESPONSE_CHARS = 200_000;

/** Generic advice appended to a truncated response. */
const DEFAULT_TRUNCATION_HINT =
  'To get the rest, repeat the call with narrower filters (a shorter date range, a smaller limit or page size, ' +
  'a specific id) or ask for fewer fields. Do not treat the data above as complete.';

/**
 * Reads the response cap from `MCP_MAX_RESPONSE_CHARS` at call time.
 * `0` disables the cap; blank, non-numeric or negative values use the default.
 */
export function getMaxResponseChars(): number {
  const raw = (process.env[MAX_RESPONSE_CHARS_ENV] ?? '').trim();
  if (raw === '') return DEFAULT_MAX_RESPONSE_CHARS;
  if (!/^\d{1,9}$/.test(raw)) return DEFAULT_MAX_RESPONSE_CHARS;
  return Number(raw);
}

/** Options for {@link ok}. */
export interface OkOptions {
  /**
   * Tool-specific advice on how to obtain the omitted part, shown when the
   * response is truncated (replaces the generic advice).
   */
  hint?: string;
  /**
   * For tools that return one whole document: the cap is raised to at least
   * this many characters. `MCP_MAX_RESPONSE_CHARS=0` still disables the cap.
   */
  documentCap?: number;
}

/**
 * Wrap a result object as an MCP text content block.
 *
 * Every MCP tool response must be serialised to JSON text.
 * Use this for successful responses.
 *
 * Responses longer than the cap (`MCP_MAX_RESPONSE_CHARS`, default 80,000
 * characters) are cut and end with a `[TRUNCATED ...]` note that says how much
 * was omitted and how to get the rest, so a broad query cannot flood the
 * model's context and the model knows the data is incomplete.
 *
 * @param result  - The result object to serialise.
 * @param options - Optional truncation hint / document cap.
 * @returns An MCP content block with `type: "text"`.
 *
 * @example
 * ```ts
 * return ok({ campaigns, count: campaigns.length });
 * ```
 */
export function ok(result: unknown, options: OkOptions = {}): { content: Array<{ type: 'text'; text: string }> } {
  // No indentation — saves LLM tokens on large responses.
  // Errors still use pretty-print (see err()) to aid human debugging.
  const text = JSON.stringify(result);
  const configured = getMaxResponseChars();
  const cap = configured === 0 ? Infinity : Math.max(configured, options.documentCap ?? 0);
  if (text.length <= cap) {
    return { content: [{ type: 'text', text }] };
  }

  let cut = text.slice(0, cap);
  // Never end on half of a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  const note =
    `\n\n[TRUNCATED: showing the first ${cut.length} of ${text.length} characters (limit ${cap}). ` +
    `${options.hint ?? DEFAULT_TRUNCATION_HINT}]`;
  return { content: [{ type: 'text', text: cut + note }] };
}

/**
 * Add the plain-language permission guidance (role missing / session expired)
 * to `forbidden` and `invalid_token`-style envelopes. Covers tools that call
 * nev-api with raw `fetch` and write their own 403 message, so every 401/403
 * the model sees says the same actionable thing. Idempotent; other envelopes
 * are returned unchanged.
 */
function withPermissionGuidance(envelope: NeventErrorEnvelope): NeventErrorEnvelope {
  const guidance = guidanceForCode(envelope.error.code);
  if (!guidance) return envelope;
  return {
    error: { ...envelope.error, message: appendPermissionGuidance(envelope.error.message, guidance) },
  };
}

/**
 * Wrap a `NeventErrorEnvelope` as an MCP error content block.
 *
 * Setting `isError: true` signals to the MCP client that this is a failure,
 * allowing the LLM to surface the structured error to the user.
 *
 * @param envelope - The structured error envelope to serialise.
 * @returns An MCP content block with `isError: true`.
 *
 * @example
 * ```ts
 * return err({ error: { type: 'not_found', message: 'Campaign not found', code: 'campaign_not_found' } });
 * ```
 */
export function err(
  envelope: NeventErrorEnvelope
): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return {
    content: [{ type: 'text', text: JSON.stringify(withPermissionGuidance(envelope), null, 2) }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

/**
 * Map any caught error into a `NeventErrorEnvelope` suitable for MCP output.
 *
 * Handles three categories:
 * - `NeventApiError` — already has a structured `NeventError` inside; unwrap it.
 * - Generic `Error`  — wrapped as `api_error` with the error's message.
 * - Unknown values   — wrapped as `api_error` with string coercion.
 *
 * @param caught - The value thrown from an async tool handler.
 * @returns A `NeventErrorEnvelope` safe to pass to `err()`.
 *
 * @example
 * ```ts
 * try {
 *   // ...
 * } catch (caught) {
 *   return err(toErrorEnvelope(caught));
 * }
 * ```
 */
export function toErrorEnvelope(caught: unknown): NeventErrorEnvelope {
  if (caught instanceof NeventApiError) {
    return { error: caught.neventError };
  }
  const message =
    caught instanceof Error
      ? caught.message
      : `Unexpected error: ${String(caught)}`;
  return {
    error: {
      type: 'api_error',
      message,
      code: 'unexpected_error',
    },
  };
}

// ---------------------------------------------------------------------------
// 409 conflict mapping (nev-api)
// ---------------------------------------------------------------------------

/** Parse an error body as a JSON object, or return `undefined` when it is not one. */
function parseJsonObject(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Machine code of a nev-api error body. nev-api answers with `{ code }` for
 * `ConflictException(code, details)` and with `{ errorCode }` for the canonical
 * `ApiError` envelope, so both are checked.
 */
function errorCodeOf(parsed: Record<string, unknown> | undefined): string | undefined {
  const raw = parsed?.['code'] ?? parsed?.['errorCode'];
  return typeof raw === 'string' ? raw : undefined;
}

/** Render the `blockers` list of a SENDER_INELIGIBLE body as readable text. */
function describeBlockers(parsed: Record<string, unknown> | undefined): string {
  const blockers = parsed?.['blockers'];
  if (!Array.isArray(blockers) || blockers.length === 0) return '';
  const labels = blockers.map((b) => {
    if (typeof b === 'string') return b;
    if (b !== null && typeof b === 'object') {
      const o = b as Record<string, unknown>;
      const label = o['label'] ?? o['code'] ?? o['name'];
      if (typeof label === 'string') return label;
    }
    return JSON.stringify(b);
  });
  return ` Blockers reported by nev-api: ${labels.join(', ')}.`;
}

/**
 * Map a 409 `SENDER_INELIGIBLE` response (nev-api sender gate, enforced on
 * schedule/send) to an actionable error. Returns `null` when the body is not
 * that conflict, so the caller falls back to its generic handling.
 *
 * The campaign is NOT scheduled when this fires. A campaign that passed the
 * gate at schedule time can still be paused later by the same gate with pause
 * code `AUTO_PAUSED_SENDER_INELIGIBLE` if the sender becomes ineligible before
 * delivery.
 *
 * @param body - Raw response body text of the 409.
 */
export function senderIneligibleEnvelope(body: string): NeventErrorEnvelope | null {
  const parsed = parseJsonObject(body);
  if (errorCodeOf(parsed) !== 'SENDER_INELIGIBLE') return null;
  return {
    error: {
      type: 'invalid_request',
      message:
        'The campaign was NOT scheduled: the sender identity or sending domain is not eligible to send (nev-api code SENDER_INELIGIBLE).' +
        describeBlockers(parsed) +
        ' Check the tenant sending profile with nevent_get_sending_profile (domain validated, sender verified), ' +
        'fix the sender or domain in the Nevent admin panel (Settings > Senders / Domains) or choose another sender for the campaign, then schedule again. ' +
        'Note: a campaign that was already scheduled can also be paused automatically by this same check, ' +
        'in which case it shows status PAUSED with pause code AUTO_PAUSED_SENDER_INELIGIBLE; fix the sender before resuming it.',
      code: 'sender_ineligible',
    },
  };
}

/**
 * Map a 409 `CAMPAIGN_SENDER_UNAVAILABLE` response (nevent-work#323: the sender
 * chosen for a campaign is not one the organization can send with) to an
 * actionable error. Returns `null` when the body is not that conflict.
 *
 * Nothing was created or scheduled when this fires. `reason` is one of
 * NOT_FOUND, NOT_MARKETING, NOT_ACTIVE, RETIRED or STARTED.
 *
 * @param body - Raw response body text of the 409.
 * @param from - The tool that got it: what the caller can do next differs (create takes a sender, schedule does not).
 */
export function campaignSenderUnavailableEnvelope(
  body: string,
  from: 'create' | 'schedule' = 'create'
): NeventErrorEnvelope | null {
  const parsed = parseJsonObject(body);
  if (errorCodeOf(parsed) !== 'CAMPAIGN_SENDER_UNAVAILABLE') return null;
  const reason = typeof parsed?.['reason'] === 'string' ? parsed['reason'] : 'UNKNOWN';
  const sender = typeof parsed?.['senderIdentityId'] === 'string' ? ` ${parsed['senderIdentityId']}` : '';
  const why: Record<string, string> = {
    NOT_FOUND: 'it is not a sender of this organization',
    NOT_MARKETING: 'it is not a marketing sender',
    NOT_ACTIVE: 'it has not been applied yet (its domain or data are still pending)',
    RETIRED: 'it has been retired and is no longer available',
    STARTED: 'the campaign has already started sending with the sender it had',
  };
  return {
    error: {
      type: 'invalid_request',
      message:
        `The sender${sender} cannot be used for this campaign: ${why[reason] ?? 'it is not available'} ` +
        `(nev-api code CAMPAIGN_SENDER_UNAVAILABLE, reason ${reason}). Nothing was created or scheduled. ` +
        (from === 'create'
          ? 'List the senders the campaign can use with nevent_get_sending_profile (senders with selectable=true) ' +
            'and choose one of them, or omit sender_identity_id to use the default sender.'
          : 'The draft keeps that sender: choose another one for it in the Nevent campaign editor, or create a new ' +
            'draft with nevent_create_campaign and a sender_identity_id that nevent_get_sending_profile lists as ' +
            'selectable, then schedule that draft.'),
      code: 'sender_unavailable',
    },
  };
}

/**
 * Map a 409 `template_edit_conflict` response (nev-api compare-and-set on
 * template writes) to an actionable error. Returns `null` when the body is not
 * that conflict.
 *
 * The write was NOT applied. This tool never retries on its own: the caller must
 * re-read the template, merge its change onto the current content and retry.
 *
 * @param templateId - Template the write targeted.
 * @param body       - Raw response body text of the 409.
 */
export function templateEditConflictEnvelope(
  templateId: string,
  body: string
): NeventErrorEnvelope | null {
  if (errorCodeOf(parseJsonObject(body)) !== 'template_edit_conflict') return null;
  return {
    error: {
      type: 'invalid_request',
      message:
        `Template "${templateId}" was changed by someone else (another editor, the image processor or an AI edit) since it was read, ` +
        'so your update was NOT applied and nothing was overwritten (nev-api code template_edit_conflict). ' +
        'Re-read the template with nevent_get_template, apply your change on top of the current content, and call the update again. ' +
        'Do not resend the same stale content.',
      code: 'template_edit_conflict',
    },
  };
}

// ---------------------------------------------------------------------------
// Operation mode guard
// ---------------------------------------------------------------------------

/**
 * Return an error envelope if the named tool is not permitted in the current
 * operation mode.  Returns `null` when the operation is allowed.
 *
 * Intended to be the first call in every tool handler:
 *
 * @param toolName - MCP tool name to check against the operation registry.
 * @returns `NeventErrorEnvelope` when blocked, or `null` when allowed.
 *
 * @example
 * ```ts
 * const denied = checkMode('nevent_create_segment');
 * if (denied) return err(denied);
 * ```
 */
export function checkMode(toolName: string): NeventErrorEnvelope | null {
  if (!isOperationAllowed(toolName)) {
    return {
      error: {
        type: 'invalid_request',
        message: getOperationDeniedMessage(toolName),
        code: 'operation_not_permitted',
      },
    };
  }
  return null;
}
