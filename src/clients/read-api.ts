/**
 * Read-only access to nev-api and nev-data-api for the coverage tools (events,
 * sales, contacts, audiences, labels, custom fields).
 *
 * Both backends are called with the session's own bearer token, so the tenant
 * scope and the role checks are the ones nev-api / nev-data-api apply to that
 * user. Errors go through `BaseClient`, which maps 401/403/404/429/5xx to a
 * `NeventApiError` carrying the backend's machine code (`code`, `errorCode` or
 * `error.code`) and the plain-language permission guidance.
 *
 * Only GET (and the read-only POSTs of nev-data-api and nev-api's compute-only `compare`) are exposed here on purpose:
 * the tools built on this class can never change data.
 *
 * @module clients/read-api
 */

import { BaseClient, NeventApiError } from './base-client.js';
import type { DataClient } from './data-client.js';
import { TIMEOUTS } from '../config/timeouts.js';
import type { QueryParamValue } from '../types/common.js';

/** Query parameters; `undefined` values are dropped by the HTTP client. */
export type ReadParams = Record<string, QueryParamValue>;

/**
 * nev-data-api answers `{ success: true, data, message, timestamp }`; return `data`.
 * Anything else (nev-api bodies, already-unwrapped values) is returned as is.
 */
export function unwrapEnvelope(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (record['success'] === true && 'data' in record) return record['data'];
  }
  return raw;
}

/**
 * The only nev-api paths {@link ReadApi.nevApiComputePost} may POST to: endpoints that COMPUTE an
 * answer and change nothing. A new entry needs a review that the endpoint is side-effect free.
 */
export const COMPUTE_POST_ALLOWED_PATHS: readonly string[] = ['/segments/compare'];

/**
 * Thin read facade over the two backends, bound to one MCP session.
 */
export class ReadApi {
  /**
   * @param dataClient   - The session's client for nev-data-api (also the source of the bearer token).
   * @param neventApiUrl - Base URL of nev-api, e.g. `https://api.nevent.es`.
   */
  constructor(
    private readonly dataClient: DataClient,
    private readonly neventApiUrl: string
  ) {}

  /** GET against nev-api with the session's current token. */
  async nevApi(path: string, params?: ReadParams, timeoutMs: number = TIMEOUTS.LONG_MS): Promise<unknown> {
    const token = this.dataClient.getJwtToken();
    if (!token) {
      throw new NeventApiError({
        type: 'authentication_error',
        message: 'No JWT token available. Authentication is required to read this data.',
        code: 'missing_token',
      });
    }
    // Same refresh callback as the session's other clients: an expired access token is
    // refreshed once (rotating the token of every client) and the request retried.
    // The callback is read per call: SessionClients wires it after the tools are registered.
    const onUnauthorized = this.dataClient.getOnUnauthorized();
    const client = new BaseClient({
      baseUrl: this.neventApiUrl,
      jwtToken: token,
      timeoutMs,
      ...(onUnauthorized ? { onUnauthorized } : {}),
    });
    return client.get<unknown>(path, params);
  }

  /**
   * POST to a nev-api endpoint that only COMPUTES an answer (no body, query params only), e.g.
   * `POST /segments/compare`. Reserved for such endpoints: anything that creates, changes,
   * sends or deletes goes through `WriteApi`, which only WRITE/DELETE tools may use.
   *
   * @throws Error when `path` is not in {@link COMPUTE_POST_ALLOWED_PATHS} (exact match, before any request or token read).
   */
  async nevApiComputePost(path: string, params?: ReadParams): Promise<unknown> {
    if (!COMPUTE_POST_ALLOWED_PATHS.includes(path)) {
      throw new Error(`nevApiComputePost is restricted to compute-only endpoints (${COMPUTE_POST_ALLOWED_PATHS.join(', ')}); "${path}" is not allowed. Use WriteApi for anything that changes data.`);
    }
    const token = this.dataClient.getJwtToken();
    if (!token) {
      throw new NeventApiError({
        type: 'authentication_error',
        message: 'No JWT token available. Authentication is required to read this data.',
        code: 'missing_token',
      });
    }
    const onUnauthorized = this.dataClient.getOnUnauthorized();
    const client = new BaseClient({
      baseUrl: this.neventApiUrl,
      jwtToken: token,
      timeoutMs: TIMEOUTS.LONG_MS,
      ...(onUnauthorized ? { onUnauthorized } : {}),
    });
    const response = await client.request<unknown>('POST', path, params !== undefined ? { params } : {});
    return response.data;
  }

  /** GET against nev-data-api (auto-refreshes the token on 401); the response envelope is unwrapped. */
  async dataApi(path: string, params?: ReadParams): Promise<unknown> {
    return unwrapEnvelope(await this.dataClient.get<unknown>(path, params));
  }

  /** Read-only POST against nev-data-api (previews, interaction timelines); the response envelope is unwrapped. */
  async dataApiPost(path: string, body: unknown): Promise<unknown> {
    return unwrapEnvelope(await this.dataClient.post<unknown>(path, body));
  }
}
