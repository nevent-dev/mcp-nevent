/**
 * Shared helpers for the read-only coverage tools (events, sales, contacts,
 * audiences, labels, custom fields).
 *
 * - {@link explainError}: maps backend precondition failures (contact profiles
 *   not published, feature switched off, session authority changed, listing
 *   infrastructure busy) to a message the model can act on, instead of a bare
 *   HTTP status.
 * - Projection helpers: backends return rich documents (some with secrets or
 *   fields the user never asked for); tools return an explicit allow-list.
 *
 * @module tools/read-support
 */

import { NeventApiError } from '../clients/base-client.js';
import { toErrorEnvelope } from './helpers.js';
import type { NeventErrorEnvelope } from '../types/common.js';

/** Annotations shared by every read-only tool of this group. */
export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Build an `invalid_request` envelope for a parameter the caller got wrong. */
export function invalidRequest(message: string, code: string, param?: string): NeventErrorEnvelope {
  return { error: { type: 'invalid_request', message, code, ...(param ? { param } : {}) } };
}

/**
 * Backend codes that mean "this data cannot be read right now / for this
 * organization", with what the model should do about it. Keys are the codes
 * nev-api and nev-data-api answer with (`code`, `errorCode` or `error.code`).
 */
const PRECONDITION_GUIDANCE: Readonly<Record<string, string>> = {
  CONTACT_PROFILES_UNPUBLISHED:
    'This view needs the contact profiles of the organization and its sub-organizations to be published, and they are not yet (a Nevent data migration step, not something the user can change). ' +
    'Do not retry. Offer a view that does not depend on it, or answer with nevent_analytics_query / nevent_segment_execute.',
  ACTIVITY_DISABLED:
    'The contact event-activity view is not enabled in this environment. Do not retry; use view "purchases" or "events" of nevent_get_contact instead.',
  ACTIVITY_UNAVAILABLE:
    'The contact event-activity service is temporarily unavailable. Retry once later; if it persists use view "purchases".',
  AUTHORITY_CHANGED:
    'The role or organization of this Nevent user changed after the connector was authorised, so this data refuses the old session. ' +
    'Ask the user to reconnect the Nevent connector and try again.',
  FAN_NOT_FOUND:
    'That contact does not exist in the organizations this session can see. Find the right id with nevent_search_contacts.',
  FANS_SEARCH_WITH_METRICS:
    'Ranking by spend or events cannot be combined with a text search. Use nevent_search_contacts to find a person, or rank without search.',
  FANS_BUSY: 'The contacts index is busy. Retry once in a few seconds, with a smaller page size.',
  FANS_TIMEOUT: 'The contacts query took too long. Retry with a smaller page size or narrower filters.',
  FANS_INDEX_UNAVAILABLE: 'The contacts index is temporarily unavailable. Retry once later.',
  FANS_SEARCH_UNAVAILABLE: 'Contact search is temporarily unavailable. Retry once later.',
  FANS_METRICS_UNAVAILABLE: 'Spend and event figures per contact are temporarily unavailable. Retry once later.',
  FANS_METRICS_SCOPE_MISMATCH: 'Spend and event figures are not available for this organization scope right now. Do not retry in a loop.',
  SALES_BUSY: 'The sales index is busy. Retry once in a few seconds, with a smaller page size.',
  SALES_TIMEOUT: 'The sales query took too long. Retry with a smaller page size or a narrower date range.',
  SALES_INDEX_UNAVAILABLE: 'The sales index is temporarily unavailable. Retry once later.',
  SALES_SEARCH_UNAVAILABLE: 'Sales search is temporarily unavailable. Retry once later.',
  SALES_SEARCH_TOO_BROAD: 'The search matches too many sales. Add a date range, an event or a more specific term.',
  OFFSET_LIMIT_EXCEEDED: 'That page is beyond the numbered-page limit. Continue with the cursor returned in the previous response (cursors.next) instead of page.',
  CURSOR_INVALID: 'The cursor is not valid (or expired). Restart from the first page.',
};

/**
 * Map a caught error to an error envelope. Known precondition codes get a
 * model-facing explanation (the backend's code is kept so it can be quoted);
 * everything else goes through the standard mapping.
 */
export function explainError(caught: unknown): NeventErrorEnvelope {
  if (caught instanceof NeventApiError) {
    const code = caught.neventError.code;
    const guidance = PRECONDITION_GUIDANCE[code];
    if (guidance !== undefined) {
      return {
        error: {
          ...caught.neventError,
          message: `${guidance} (backend code ${code}; HTTP detail: ${caught.neventError.message})`,
        },
      };
    }
  }
  return toErrorEnvelope(caught);
}

// ---------------------------------------------------------------------------
// Parameter rules
// ---------------------------------------------------------------------------

/**
 * Reject optional parameters the chosen `view` ignores, so the model learns
 * instead of reading an answer that silently did not honour its filter.
 *
 * @param values  - The tool's validated params.
 * @param view    - The selected view.
 * @param allowed - Params each view accepts besides the always-valid ones.
 * @param names   - Every view-dependent param name of the tool.
 * @returns An error envelope, or `null` when every given param applies.
 */
export function rejectInapplicableParams(
  values: Record<string, unknown>,
  view: string,
  allowed: Readonly<Record<string, readonly string[]>>,
  names: readonly string[]
): NeventErrorEnvelope | null {
  const applicable = new Set(allowed[view] ?? []);
  for (const name of names) {
    if (values[name] !== undefined && !applicable.has(name)) {
      return invalidRequest(
        `"${name}" does not apply to view "${view}". Applicable optional params: ${[...applicable].join(', ') || 'none'}.`,
        'param_not_applicable',
        name
      );
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

/** `value` as a plain record, or `{}` when it is not an object. */
export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `value` as an array, or `[]`. Unwraps the common `{ content: [...] }` page envelope. */
export function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const content = asRecord(value)['content'];
  return Array.isArray(content) ? content : [];
}

/** Copy only the listed keys that are present (not `undefined`) in `source`. */
export function pick(source: unknown, keys: readonly string[]): Record<string, unknown> {
  const record = asRecord(source);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  return out;
}

/** Shorten free text so one long description cannot flood the context. */
export function clip(value: unknown, max: number): unknown {
  if (typeof value !== 'string' || value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

/** A list cut to `max` items, with the real total so the model knows it is partial. */
export interface CappedList {
  items: unknown[];
  total: number;
  truncated: boolean;
}

/** Cut `list` to `max` items, mapping each through `project`. */
export function capList(list: unknown[], max: number, project: (item: unknown) => unknown): CappedList {
  return {
    items: list.slice(0, max).map(project),
    total: list.length,
    truncated: list.length > max,
  };
}

/** Expand `YYYY-MM-DD` to a UTC instant (start or end of that day); full instants pass through. */
export function toInstant(value: string, edge: 'start' | 'end'): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return edge === 'start' ? `${value}T00:00:00Z` : `${value}T23:59:59.999Z`;
}
