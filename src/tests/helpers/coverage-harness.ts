/**
 * Test harness for the coverage tools: a mock MCP server that captures handlers,
 * a routed `fetch` double and small result parsers.
 *
 * Not a test file (no `.test.ts`): imported by the coverage-*.test.ts suites.
 */

import { expect, vi } from 'vitest';
import { runWithToolCallContext } from '../../call-context.js';
import { DataClient } from '../../clients/data-client.js';
import { registerEventDetailTool } from '../../tools/event-detail.js';
import { registerSalesTools } from '../../tools/sales.js';
import { registerContactTools } from '../../tools/contacts.js';
import { registerAudienceTools } from '../../tools/audience.js';
import { registerEventTools } from '../../tools/events.js';
import { registerCampaignOpsTools } from '../../tools/campaign-ops.js';
import { registerAudienceOpsTools } from '../../tools/audience-ops.js';
import { registerAudienceStatusTools } from '../../tools/audience-status.js';
import { registerEventOpsTools } from '../../tools/event-ops.js';
import { registerCouponReadTools } from '../../tools/coupons.js';
import { registerWhatsAppTemplateReadTools } from '../../tools/whatsapp-templates-read.js';
import { registerWhatsAppTemplateOpsTools } from '../../tools/whatsapp-templates-ops.js';
import { registerChannelPreviewTool } from '../../tools/channel-preview.js';
import { registerChannelSendTools } from '../../tools/channel-sends.js';
import { registerNewsletterTools } from '../../tools/newsletters.js';
import { registerSendingSetupTool } from '../../tools/sending-setup.js';
import { registerRegistrationReadTools } from '../../tools/registrations-read.js';
import { registerRegistrationOpsTools } from '../../tools/registrations-ops.js';
import { registerAiAnalyticsTools } from '../../tools/ai-analytics.js';
import { registerAppActivityTool } from '../../tools/app-activity.js';
import { registerExportTool } from '../../tools/data-export.js';
import { registerInboxReadTools } from '../../tools/inbox-read.js';
import { registerInboxOpsTools } from '../../tools/inbox-ops.js';
import { registerChatbotMetricsTool } from '../../tools/chatbot-metrics.js';
import { registerLoyaltyReadTool } from '../../tools/loyalty-read.js';
import { registerLoyaltyOpsTool } from '../../tools/loyalty-ops.js';
import { registerEngagementTools } from '../../tools/engagement.js';
import { registerTenantSettingsTools } from '../../tools/tenant-settings.js';
import { registerIntegrationStatusTool } from '../../tools/integration-status.js';
import { registerPaidMediaExtraTools } from '../../tools/paid-media-extra.js';
import { registerPaidMediaSyncTool } from '../../tools/paid-media-sync.js';
import { registerShortUrlOpsTools } from '../../tools/short-urls-ops.js';
import { ShortUrlClient } from '../../clients/short-url-client.js';

export const API = 'https://api.nevent.es';
export const DATA = 'https://data.nevent.es';
export const EVENT_ID = '507f1f77bcf86cd799439011';
export const USER_ID = '64f3a1b2c8e94d001e2a7f3c';

type ToolHandler = (params: Record<string, unknown>) => Promise<unknown>;

/** Minimal McpServer double: records handler, description and annotations of each tool. */
export function makeMockServer(maskPersonalData = false) {
  const handlers: Record<string, ToolHandler> = {};
  const annotations: Record<string, Record<string, unknown>> = {};
  const descriptions: Record<string, string> = {};
  const schemas: Record<string, Record<string, unknown>> = {};
  return {
    annotations,
    descriptions,
    schemas,
    tool(name: string, description: string, schema: Record<string, unknown>, ann: unknown, handler: ToolHandler) {
      handlers[name] = handler;
      annotations[name] = ann as Record<string, unknown>;
      descriptions[name] = description;
      schemas[name] = schema;
    },
    async invoke(name: string, params: Record<string, unknown> = {}) {
      if (!handlers[name]) throw new Error(`Tool "${name}" not registered`);
      // Same context the real call wrapper opens; `maskPersonalData` mirrors a restricted session.
      const ctx = { toolName: name, userId: null, getTenantId: () => null, getHomeTenantId: () => null, maskPersonalData };
      return runWithToolCallContext(ctx, () => handlers[name]!(params));
    },
  };
}

/** A fetch `Response` double with JSON content type. */
export function jsonResponse(body: unknown, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(typeof body === 'string' ? JSON.parse(body) : body),
  } as unknown as Response;
}

/** A recorded call to the fetch double. */
export interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

type Route = (url: URL, call: RecordedCall) => unknown;

/**
 * A routed `fetch` double.
 *
 * Routes are keyed `"<METHOD> <origin><pathname>"`. A route returns the JSON body (status 200),
 * or `{ __status, body }` for another status. Anything unrouted answers 404 and is recorded.
 */
export function routedFetch(routes: Record<string, Route | unknown>) {
  const calls: RecordedCall[] = [];
  const impl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const call: RecordedCall = {
      method,
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const key = `${method} ${url.origin}${url.pathname}`;
    if (!(key in routes)) return jsonResponse({ message: `unrouted ${key}` }, 404);
    const route = routes[key];
    const result = typeof route === 'function' ? (route as Route)(url, call) : route;
    if (result !== null && typeof result === 'object' && '__status' in (result as Record<string, unknown>)) {
      const { __status, body } = result as { __status: number; body: unknown };
      return jsonResponse(body, __status);
    }
    return jsonResponse(result);
  });
  return { impl, calls };
}

/** Shorthand for a non-200 route result. */
export function status(code: number, body: unknown): { __status: number; body: unknown } {
  return { __status: code, body };
}

/** Wrap data like nev-data-api does. */
export function dataEnvelope(data: unknown) {
  return { success: true, data, message: 'ok', timestamp: '2026-12-03T00:00:00Z' };
}

/** Register the coverage tools (and the provenance tool) on a mock server and stub `fetch`. */
export function setupCoverage(fetchImpl: ReturnType<typeof vi.fn>, jwt = 'test-jwt') {
  const dataClient = new DataClient({ baseUrl: DATA, jwtToken: jwt }, 'tenant-xyz');
  const server = makeMockServer();
  registerEventTools(server as never, dataClient, API);
  registerEventDetailTool(server as never, dataClient, API);
  registerSalesTools(server as never, dataClient, API);
  registerContactTools(server as never, dataClient, API);
  registerAudienceTools(server as never, dataClient, API);
  vi.stubGlobal('fetch', fetchImpl);
  return { server, dataClient };
}

/** Register the phase 2 action tools (and their read companions) on a mock server and stub `fetch`. */
export function setupOps(fetchImpl: ReturnType<typeof vi.fn>, jwt = 'test-jwt') {
  const dataClient = new DataClient({ baseUrl: DATA, jwtToken: jwt }, 'tenant-xyz');
  const server = makeMockServer();
  registerCampaignOpsTools(server as never, dataClient, API);
  registerAudienceOpsTools(server as never, dataClient, API);
  registerAudienceStatusTools(server as never, dataClient, API);
  registerEventOpsTools(server as never, dataClient, API);
  registerCouponReadTools(server as never, dataClient, API);
  vi.stubGlobal('fetch', fetchImpl);
  return { server, dataClient };
}

/** A bearer token with a subject and an organization, as every real session has (the confirmation token binds to them). */
export const TEST_SESSION_JWT = `h.${Buffer.from(JSON.stringify({ sub: 'user-test', tenantId: 'tenant-xyz' })).toString('base64url')}.s`;

/** Register the phase 3 channel tools on a mock server and stub `fetch`. */
export function setupChannels(fetchImpl: ReturnType<typeof vi.fn>, jwt = TEST_SESSION_JWT, maskPersonalData = false) {
  const dataClient = new DataClient({ baseUrl: DATA, jwtToken: jwt }, 'tenant-xyz');
  const server = makeMockServer(maskPersonalData);
  registerWhatsAppTemplateReadTools(server as never, dataClient, API);
  registerWhatsAppTemplateOpsTools(server as never, dataClient, API);
  registerChannelPreviewTool(server as never, dataClient, API);
  registerChannelSendTools(server as never, dataClient, API);
  registerNewsletterTools(server as never, dataClient, API);
  registerSendingSetupTool(server as never, dataClient, API);
  registerRegistrationReadTools(server as never, dataClient, API);
  registerRegistrationOpsTools(server as never, dataClient, API);
  vi.stubGlobal('fetch', fetchImpl);
  return { server, dataClient };
}

/** Register the phase 4 AI and analytics tools on a mock server and stub `fetch`. */
export function setupAi(fetchImpl: ReturnType<typeof vi.fn>, jwt = TEST_SESSION_JWT, maskPersonalData = false) {
  const dataClient = new DataClient({ baseUrl: DATA, jwtToken: jwt }, 'tenant-xyz');
  const server = makeMockServer(maskPersonalData);
  registerAiAnalyticsTools(server as never, dataClient, API);
  registerAppActivityTool(server as never, dataClient, API);
  registerExportTool(server as never, dataClient, API);
  vi.stubGlobal('fetch', fetchImpl);
  return { server, dataClient };
}

/** Register the phase 5 tools on a mock server and stub `fetch`. */
export function setupPhase5(fetchImpl: ReturnType<typeof vi.fn>, jwt = TEST_SESSION_JWT, maskPersonalData = false) {
  const dataClient = new DataClient({ baseUrl: DATA, jwtToken: jwt }, 'tenant-xyz');
  const server = makeMockServer(maskPersonalData);
  registerInboxReadTools(server as never, dataClient, API);
  registerInboxOpsTools(server as never, dataClient, API);
  registerChatbotMetricsTool(server as never, dataClient, API);
  registerLoyaltyReadTool(server as never, dataClient, API);
  registerLoyaltyOpsTool(server as never, dataClient, API);
  registerEngagementTools(server as never, dataClient, API);
  registerTenantSettingsTools(server as never, dataClient, API);
  registerIntegrationStatusTool(server as never, dataClient, API);
  registerPaidMediaExtraTools(server as never, dataClient, API);
  registerPaidMediaSyncTool(server as never, dataClient, API);
  registerShortUrlOpsTools(server as never, new ShortUrlClient({ baseUrl: API, jwtToken: jwt }), dataClient);
  vi.stubGlobal('fetch', fetchImpl);
  return { server, dataClient };
}

export function parse(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;
}

export function errorOf(result: unknown): { type: string; message: string; code: string; param?: string } {
  expect((result as { isError?: boolean }).isError).toBe(true);
  return (parse(result) as { error: { type: string; message: string; code: string; param?: string } }).error;
}

/** The `confirmation_token` a preview answer carries (the error message quotes it), or `undefined`. */
export function tokenOf(result: unknown): string | undefined {
  const message = (parse(result) as { error?: { message?: string } }).error?.message ?? '';
  return /confirmation_token="([^"]+)"/.exec(message)?.[1];
}

/**
 * Do what a well-behaved model does: call a send tool without `confirmed`, take the token of the preview
 * and call again with `confirmed: true` and that token. Returns the result of the second call.
 */
export async function previewThenConfirm(
  server: { invoke: (name: string, params?: Record<string, unknown>) => Promise<unknown> },
  tool: string,
  params: Record<string, unknown>
): Promise<unknown> {
  const token = tokenOf(await server.invoke(tool, params));
  expect(token, `the preview of ${tool} must carry a confirmation_token`).toBeTruthy();
  return server.invoke(tool, { ...params, confirmed: true, confirmation_token: token });
}
