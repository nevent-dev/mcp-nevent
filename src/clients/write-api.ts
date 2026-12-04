/**
 * Write access to nev-api for the action tools (campaign actions, labels, contact edits,
 * coupons, invitations, ticket support, event lifecycle, segment maintenance).
 *
 * Kept apart from {@link ReadApi} on purpose: `ReadApi` can only GET, so the read tools built
 * on it can never change data; every tool that imports this module is classified WRITE or
 * DELETE in `TOOL_OPERATIONS` (a test pins that).
 *
 * The request carries the session's own bearer token. The tenant is never a parameter: nev-api
 * resolves it from the JWT and applies the role checks (`@PreAuthorize`) of that user. Errors go
 * through `BaseClient`, which maps 401/403/404/429/5xx to a `NeventApiError` with the backend's
 * machine code and the plain-language permission guidance. An expired access token is refreshed
 * once and the call retried, like the session's other clients.
 *
 * @module clients/write-api
 */

import { BaseClient, NeventApiError } from './base-client.js';
import type { DataClient } from './data-client.js';
import { TIMEOUTS } from '../config/timeouts.js';
import type { QueryParamValue } from '../types/common.js';

/** HTTP methods the action tools use. */
export type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Result of a write call: the HTTP status and the parsed body (`''` for an empty 2xx). */
export interface WriteResult {
  status: number;
  data: unknown;
}

/**
 * Thin write facade over nev-api, bound to one MCP session.
 */
export class WriteApi {
  /**
   * @param dataClient   - The session's client for nev-data-api (the source of the bearer token and of the refresh callback).
   * @param neventApiUrl - Base URL of nev-api, e.g. `https://api.nevent.es`.
   */
  constructor(
    private readonly dataClient: DataClient,
    private readonly neventApiUrl: string
  ) {}

  /**
   * Call a nev-api write endpoint with the session's current token.
   *
   * @param method - HTTP method.
   * @param path   - Path starting with `/`; ids in it must already be `encodeURIComponent`-ed.
   * @param body   - JSON body, when the endpoint takes one.
   * @param params - Query parameters; `undefined` values are dropped.
   * @param headers - Extra request headers (`Idempotency-Key` of the push broadcast).
   * @throws `NeventApiError` for a missing token and for every non-2xx answer.
   */
  async nevApi(
    method: WriteMethod,
    path: string,
    body?: unknown,
    params?: Record<string, QueryParamValue>,
    headers?: Record<string, string>
  ): Promise<WriteResult> {
    const token = this.dataClient.getJwtToken();
    if (!token) {
      throw new NeventApiError({
        type: 'authentication_error',
        message: 'No JWT token available. Authentication is required for this action.',
        code: 'missing_token',
      });
    }
    // The callback is read per call: SessionClients wires it after the tools are registered.
    const onUnauthorized = this.dataClient.getOnUnauthorized();
    const client = new BaseClient({
      baseUrl: this.neventApiUrl,
      jwtToken: token,
      timeoutMs: TIMEOUTS.LONG_MS,
      ...(onUnauthorized ? { onUnauthorized } : {}),
    });
    const response = await client.request<unknown>(method, path, {
      ...(body !== undefined ? { body } : {}),
      ...(params !== undefined ? { params } : {}),
      ...(headers !== undefined ? { headers } : {}),
    });
    return { status: response.status, data: response.data };
  }

  /**
   * GET that belongs to a write flow (pre-flight state checks, duplicate checks).
   * Same token and refresh handling as {@link nevApi}.
   */
  async nevApiGet(path: string, params?: Record<string, QueryParamValue>, timeoutMs: number = TIMEOUTS.LONG_MS): Promise<unknown> {
    const token = this.dataClient.getJwtToken();
    if (!token) {
      throw new NeventApiError({
        type: 'authentication_error',
        message: 'No JWT token available. Authentication is required for this action.',
        code: 'missing_token',
      });
    }
    const onUnauthorized = this.dataClient.getOnUnauthorized();
    const client = new BaseClient({
      baseUrl: this.neventApiUrl,
      jwtToken: token,
      timeoutMs,
      ...(onUnauthorized ? { onUnauthorized } : {}),
    });
    return client.get<unknown>(path, params);
  }
}
