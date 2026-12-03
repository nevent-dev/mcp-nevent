/**
 * Per-user hourly write limit in OAuth sessions (`createHttpApp`).
 * MongoDB is stubbed; the app, SDK auth, MCP transport and tools are real.
 * Upstream hosts are unreachable stubs: a write that runs and fails still
 * consumes budget, which is exactly what the limiter promises.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// OPERATION_MODE is resolved at module load: writes only reach the limiter in FULL mode (as in production).
vi.hoisted(() => {
  process.env['NEVENT_OPERATION_MODE'] = 'FULL';
});

vi.mock('../auth/oauth-stores.js', () => ({
  createOAuthStores: async () => ({
    clients: { getClient: async () => undefined, registerClient: async (c: unknown) => c },
    authCodes: {},
    refreshTokens: {},
    mongoClient: { close: async () => undefined },
  }),
}));
vi.mock('../tools/logging.js', () => ({
  createToolCallLogger: () => ({ warmUp: async () => undefined }),
  applyLoggingToServer: () => undefined,
}));

import { createHttpApp, type HttpTransportConfig } from '../transports/http.js';
import { TokenService } from '../auth/token-service.js';
import {
  parseOAuthWritesPerHour,
  DEFAULT_OAUTH_WRITES_PER_HOUR,
} from '../tools/write-rate-limit.js';

const SECRET = 'oauth-write-limit-test-secret-oauth-write';
const WRITE_TOOL = 'nevent_reset_tenant'; // WRITE-class (DELETE), no arguments
const READ_TOOL = 'nevent_help';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of stops.splice(0)) await stop();
});

async function start(overrides: Partial<HttpTransportConfig> = {}): Promise<string> {
  const result = await createHttpApp({
    port: 0,
    mcpServerUrl: new URL('https://mcp.example.test'),
    jwtSecret: SECRET,
    mongoUri: 'mongodb://stub',
    neventApiUrl: 'http://127.0.0.1:1', // refused immediately
    dataApiUrl: 'http://127.0.0.1:1',
    ...overrides,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = result.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  stops.push(async () => {
    await result.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

async function connect(baseUrl: string, userId: string, tenantId = 't1'): Promise<Client> {
  const accessToken = new TokenService(SECRET).generateAccessToken({
    userId, email: `${userId}@nevent.es`, role: 'ADMIN', tenantId, clientId: 'c1', scopes: ['mcp:tools'],
  }).accessToken;
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: 'write-limit-test', version: '0.0.0' });
  await client.connect(transport);
  stops.push(() => client.close());
  return client;
}

async function call(client: Client, name: string): Promise<{ isError: boolean; text: string }> {
  const res = await client.callTool({ name, arguments: {} });
  const content = res.content as Array<{ type: string; text?: string }>;
  return { isError: res.isError === true, text: content.map((c) => c.text ?? '').join('') };
}

const isLimited = (text: string): boolean => text.includes('write_rate_limit_exceeded');

describe('parseOAuthWritesPerHour', () => {
  it('defaults to 60 and flags invalid values without disabling the limit', () => {
    expect(parseOAuthWritesPerHour(undefined)).toEqual({ value: DEFAULT_OAUTH_WRITES_PER_HOUR, invalid: false });
    expect(DEFAULT_OAUTH_WRITES_PER_HOUR).toBe(60);
    expect(parseOAuthWritesPerHour('abc')).toEqual({ value: 60, invalid: true });
    expect(parseOAuthWritesPerHour('-1')).toEqual({ value: 60, invalid: true });
    expect(parseOAuthWritesPerHour('5000')).toEqual({ value: 60, invalid: true });
  });
  it('accepts a budget and 0 (disabled)', () => {
    expect(parseOAuthWritesPerHour('25')).toEqual({ value: 25, invalid: false });
    expect(parseOAuthWritesPerHour('0')).toEqual({ value: 0, invalid: false });
  });
});

describe('OAuth write limit (wiring)', () => {
  it('blocks writes after the budget with an actionable error; reads are never limited', async () => {
    const baseUrl = await start({ writesPerHour: 2 });
    const client = await connect(baseUrl, 'user-a');

    for (let i = 0; i < 2; i++) {
      const r = await call(client, WRITE_TOOL);
      expect(isLimited(r.text), `write #${i + 1} must run`).toBe(false);
    }
    const limited = await call(client, WRITE_TOOL);
    expect(limited.isError).toBe(true);
    expect(isLimited(limited.text)).toBe(true);
    expect(limited.text).toMatch(/2 write operations per hour/);
    expect(limited.text).toMatch(/Nothing was executed/);
    expect(limited.text).toMatch(/Do not retry/);
    expect(limited.text).toMatch(/minute/);

    const read = await call(client, READ_TOOL);
    expect(isLimited(read.text)).toBe(false);
    expect(read.isError).toBe(false);
  });

  it('the budget belongs to the user, not the session: a new session does not reset it', async () => {
    const baseUrl = await start({ writesPerHour: 1 });
    const first = await connect(baseUrl, 'user-a');
    expect(isLimited((await call(first, WRITE_TOOL)).text)).toBe(false);
    const second = await connect(baseUrl, 'user-a');
    expect(isLimited((await call(second, WRITE_TOOL)).text)).toBe(true);
  });

  it('other users (and the same user in another tenant) have their own budget', async () => {
    const baseUrl = await start({ writesPerHour: 1 });
    const a = await connect(baseUrl, 'user-a');
    expect(isLimited((await call(a, WRITE_TOOL)).text)).toBe(false);
    expect(isLimited((await call(a, WRITE_TOOL)).text)).toBe(true);

    const b = await connect(baseUrl, 'user-b');
    expect(isLimited((await call(b, WRITE_TOOL)).text)).toBe(false);
    const aOtherTenant = await connect(baseUrl, 'user-a', 't2');
    expect(isLimited((await call(aOtherTenant, WRITE_TOOL)).text)).toBe(false);
  });

  it('MCP_OAUTH_WRITES_PER_HOUR=0 disables the limit', async () => {
    vi.stubEnv('MCP_OAUTH_WRITES_PER_HOUR', '0');
    const baseUrl = await start();
    const client = await connect(baseUrl, 'user-a');
    for (let i = 0; i < 5; i++) {
      expect(isLimited((await call(client, WRITE_TOOL)).text)).toBe(false);
    }
  });

  it('with no configuration the default budget (60/hour) applies', async () => {
    const baseUrl = await start();
    const client = await connect(baseUrl, 'user-a');
    for (let i = 0; i < 60; i++) {
      expect(isLimited((await call(client, WRITE_TOOL)).text), `write #${i + 1}`).toBe(false);
    }
    expect(isLimited((await call(client, WRITE_TOOL)).text)).toBe(true);
  }, 60_000);
});
