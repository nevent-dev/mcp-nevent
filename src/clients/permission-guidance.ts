/**
 * Plain-language guidance appended to permission errors (HTTP 401 / 403).
 *
 * The LLM reads tool errors verbatim and relays them to promoters who are not
 * technical. A bare "Forbidden" leads the model to improvise ("ask someone to
 * activate a mode on your account"), so every 401/403 carries the same short,
 * actionable explanation of what actually happened and what the user can do.
 *
 * Single source of truth: used by `BaseClient.buildApiError` (typed clients)
 * and by `err()` in `tools/helpers.ts` (tools that call nev-api with raw
 * `fetch` and build their own envelopes). `appendPermissionGuidance` is
 * idempotent so both layers can apply it to the same message.
 *
 * @module clients/permission-guidance
 */

/** Marker present in every guidance text; used to keep the append idempotent. */
const GUIDANCE_MARKER = '[Nevent permissions]';

/** Guidance for HTTP 403: the account is authenticated but lacks the role. */
export const FORBIDDEN_GUIDANCE =
  `${GUIDANCE_MARKER} The Nevent user logged in to this connector does not have the role required for this action in this organization ` +
  '(management actions such as creating or changing data usually require the Admin or Owner role). Tell the user this plainly. Do not retry the call and do not suggest ' +
  'activating any mode or setting. They can ask the Owner of their organization to change their role in the Nevent admin panel, ' +
  'or check that they connected with the right Nevent account (email) and organization.';

/** Guidance for HTTP 401: the session token is missing, expired or invalid. */
export const UNAUTHORIZED_GUIDANCE =
  `${GUIDANCE_MARKER} The Nevent session of this connector has expired or is no longer valid. ` +
  'Ask the user to reconnect the Nevent connector (disconnect and connect it again from the connector settings, signing in to Nevent) ' +
  'and then try again. (Operator hint, self-hosted/stdio: check that NEVENT_JWT_TOKEN is set and not expired.)';

/** Error codes emitted for a missing/expired session, across clients and tools. */
const UNAUTHORIZED_CODES = new Set(['invalid_token', 'unauthorized', 'token_expired']);

/**
 * Pick the guidance matching an error `code`, or `undefined` when the code is
 * not a permission error.
 */
export function guidanceForCode(code: string | undefined): string | undefined {
  if (code === 'forbidden') return FORBIDDEN_GUIDANCE;
  if (code !== undefined && UNAUTHORIZED_CODES.has(code)) return UNAUTHORIZED_GUIDANCE;
  return undefined;
}

/**
 * Append `guidance` to `message` unless it is already there.
 *
 * @param message  - Error message produced by the client or tool.
 * @param guidance - One of the guidance constants.
 */
export function appendPermissionGuidance(message: string, guidance: string): string {
  if (message.includes(GUIDANCE_MARKER)) return message;
  return `${message} ${guidance}`;
}
