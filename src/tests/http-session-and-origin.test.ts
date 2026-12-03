/**
 * Session lifetime (idle TTL, 404 on unknown session) and Origin validation /
 * CORS wiring of `createHttpApp`. MongoDB is stubbed; the Express app, SDK
 * auth, MCP transport and tool registration are real.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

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
import { buildOriginPolicy, DEFAULT_ALLOWED_ORIGINS } from '../transports/origin-policy.js';
import { parseSessionIdleTtlMs, DEFAULT_SESSION_IDLE_TTL_MS } from '../transports/session-policy.js';

const SECRET = 'session-origin-test-secret-session-origin';
const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

interface Running {
  baseUrl: string;
  shutdown: () => Promise<void>;
  server: Server;
}
const running: Running[] = [];
const clients: Client[] = [];

async function start(overrides: Partial<HttpTransportConfig> = {}): Promise<Running> {
  const result = await createHttpApp({
    port: 0,
    mcpServerUrl: new URL('https://mcp.example.test'),
    jwtSecret: SECRET,
    mongoUri: 'mongodb://stub',
    neventApiUrl: 'http://stub-nev-api',
    dataApiUrl: 'http://stub-data-api',
    ...overrides,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = result.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const r = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, shutdown: result.shutdown, server };
  running.push(r);
  return r;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled(clients.splice(0).map((c) => c.close()));
  for (const r of running.splice(0)) {
    await r.shutdown();
    await new Promise<void>((resolve) => r.server.close(() => resolve()));
  }
});

function token(): string {
  return new TokenService(SECRET).generateAccessToken({
    userId: 'user-1', email: 'u@nevent.es', role: 'ADMIN', tenantId: 't1', clientId: 'c1', scopes: ['mcp:tools'],
  }).accessToken;
}
const AUTH = () => ({ Authorization: `Bearer ${token()}` });

async function connect(baseUrl: string): Promise<{ client: Client; sessionId: string }> {
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), { requestInit: { headers: AUTH() } });
  const client = new Client({ name: 'session-test', version: '0.0.0' });
  await client.connect(transport);
  clients.push(client);
  return { client, sessionId: transport.sessionId! };
}

const rpc = (id: number, method: string) => JSON.stringify({ jsonrpc: '2.0', id, method });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
describe('session policy parsing', () => {
  it('defaults to 30 minutes and ignores invalid values', () => {
    expect(parseSessionIdleTtlMs(undefined)).toBe(DEFAULT_SESSION_IDLE_TTL_MS);
    expect(parseSessionIdleTtlMs('')).toBe(DEFAULT_SESSION_IDLE_TTL_MS);
    expect(parseSessionIdleTtlMs('abc')).toBe(DEFAULT_SESSION_IDLE_TTL_MS);
    expect(parseSessionIdleTtlMs('0')).toBe(DEFAULT_SESSION_IDLE_TTL_MS);
    expect(parseSessionIdleTtlMs('-5')).toBe(DEFAULT_SESSION_IDLE_TTL_MS);
    expect(parseSessionIdleTtlMs('99999')).toBe(DEFAULT_SESSION_IDLE_TTL_MS);
  });
  it('parses minutes (decimals allowed)', () => {
    expect(parseSessionIdleTtlMs('60')).toBe(3_600_000);
    expect(parseSessionIdleTtlMs('0.5')).toBe(30_000);
  });
});

describe('sessions — 404 for unknown session, 400 for malformed', () => {
  it('POST with an unknown Mcp-Session-Id returns 404 with a JSON-RPC error', async () => {
    const { baseUrl } = await start();
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH(), 'Mcp-Session-Id': 'does-not-exist' },
      body: rpc(1, 'tools/list'),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { jsonrpc: string; error: { code: number; message: string } };
    expect(body.jsonrpc).toBe('2.0');
    expect(body.error.code).toBe(-32001);
    expect(body.error.message).toMatch(/initialize/i);
  });

  it('prototype property names as session id are just unknown sessions (404, never a crash)', async () => {
    const { baseUrl } = await start();
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      for (const headers of [{ ...MCP_HEADERS, ...AUTH() }, { ...MCP_HEADERS }]) {
        const res = await fetch(baseUrl, {
          method: 'POST',
          headers: { ...headers, 'Mcp-Session-Id': id },
          body: rpc(1, 'tools/list'),
        });
        expect(res.status, id).toBe(404);
      }
      const del = await fetch(baseUrl, { method: 'DELETE', headers: { ...AUTH(), 'Mcp-Session-Id': id } });
      expect(del.status, id).toBe(404);
    }
  });

  it('POST without a session id that is not initialize stays 400', async () => {
    const { baseUrl } = await start();
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH() },
      body: rpc(1, 'tools/list'),
    });
    expect(res.status).toBe(400);
  });

  it('GET and DELETE: unknown id -> 404, missing id -> 400', async () => {
    const { baseUrl } = await start();
    for (const method of ['GET', 'DELETE']) {
      const unknown = await fetch(baseUrl, {
        method,
        headers: { ...AUTH(), Accept: 'text/event-stream', 'Mcp-Session-Id': 'nope' },
      });
      expect(unknown.status, `${method} unknown`).toBe(404);
      const missing = await fetch(baseUrl, { method, headers: { ...AUTH(), Accept: 'text/event-stream' } });
      expect(missing.status, `${method} missing`).toBe(400);
    }
  });

  it('anonymous discovery: unknown session id -> 404 (not 401/400)', async () => {
    const { baseUrl } = await start();
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, 'Mcp-Session-Id': 'stale-anon' },
      body: rpc(1, 'tools/list'),
    });
    expect(res.status).toBe(404);
  });

  it('anonymous tools/call without a token still gets 401 (OAuth trigger unchanged)', async () => {
    const { baseUrl } = await start();
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, 'Mcp-Session-Id': 'stale-anon' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nevent_help', arguments: {} } }),
    });
    expect(res.status).toBe(401);
  });
});

describe('sessions — idle TTL', () => {
  it('a session that keeps being used survives past the TTL; an idle one expires with 404', async () => {
    const { baseUrl } = await start({ sessionIdleTtlMs: 500, sessionSweepIntervalMs: 50 });
    const { client, sessionId } = await connect(baseUrl);
    // The SDK client holds a GET stream open (a stream pins the session); drop it so only idle time counts.
    await client.close();
    const ping = () =>
      fetch(baseUrl, {
        method: 'POST',
        headers: { ...MCP_HEADERS, ...AUTH(), 'Mcp-Session-Id': sessionId },
        body: rpc(7, 'ping'),
      });

    // Total elapsed (~800 ms) exceeds the 500 ms TTL, but each gap is < TTL.
    for (let i = 0; i < 4; i++) {
      await sleep(200);
      expect((await ping()).status, `ping #${i}`).toBe(200);
    }

    // Now go idle for longer than the TTL.
    await sleep(900);
    const expired = await ping();
    expect(expired.status).toBe(404);

    const health = (await (await fetch(new URL('/health', baseUrl))).json()) as { activeSessions: number };
    expect(health.activeSessions).toBe(0);
  });

  it('expiry is enforced on access even before the sweep runs', async () => {
    const { baseUrl } = await start({ sessionIdleTtlMs: 200, sessionSweepIntervalMs: 60_000 });
    const { client, sessionId } = await connect(baseUrl);
    // The SDK client holds a GET stream open (a stream pins the session); drop it so only idle time counts.
    await client.close();
    await sleep(350);
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH(), 'Mcp-Session-Id': sessionId },
      body: rpc(1, 'ping'),
    });
    expect(res.status).toBe(404);
  });

  it('a session with an open SSE stream is not reaped while it is open; the idle clock restarts when it closes', async () => {
    const { baseUrl } = await start({ sessionIdleTtlMs: 300, sessionSweepIntervalMs: 50 });
    const { sessionId } = await connect(baseUrl);
    const post = (id: number) =>
      fetch(baseUrl, {
        method: 'POST',
        headers: { ...MCP_HEADERS, ...AUTH(), 'Mcp-Session-Id': sessionId },
        body: rpc(id, 'ping'),
      });

    // Open our own GET stream (a second concurrent stream is allowed to be
    // rejected by the SDK with 409 when the test client already holds one;
    // either way a stream is open on the session while the test runs).
    const abort = new AbortController();
    const stream = await fetch(baseUrl, {
      method: 'GET',
      headers: { ...AUTH(), Accept: 'text/event-stream', 'Mcp-Session-Id': sessionId },
      signal: abort.signal,
    });
    expect([200, 409]).toContain(stream.status);

    await sleep(900); // 3x the TTL with a stream open: must survive the sweep
    expect((await post(1)).status).toBe(200);

    // Close every stream (ours and the test client's), then go idle past the TTL.
    abort.abort();
    await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    await sleep(900);
    expect((await post(2)).status).toBe(404);
  });

  it('honours MCP_SESSION_IDLE_TTL_MINUTES', async () => {
    vi.stubEnv('MCP_SESSION_IDLE_TTL_MINUTES', '0.005'); // 300 ms
    const { baseUrl } = await start({ sessionSweepIntervalMs: 60_000 });
    const { client, sessionId } = await connect(baseUrl);
    // The SDK client holds a GET stream open (a stream pins the session); drop it so only idle time counts.
    await client.close();
    await sleep(450);
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH(), 'Mcp-Session-Id': sessionId },
      body: rpc(1, 'ping'),
    });
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
describe('origin policy (unit)', () => {
  const serverUrl = new URL('https://mcp.nevent.ai');

  it('defaults allow the supported clients and the server itself', () => {
    const p = buildOriginPolicy({ serverUrl, nodeEnv: 'production' });
    for (const o of DEFAULT_ALLOWED_ORIGINS) expect(p.isAllowed(o), o).toBe(true);
    expect(p.isAllowed('https://mcp.nevent.ai')).toBe(true);
    expect(p.isAllowed('https://evil.example')).toBe(false);
    expect(p.isAllowed('https://claude.ai.evil.example')).toBe(false);
    expect(p.isAllowed('null')).toBe(false);
  });

  it('localhost only outside production', () => {
    expect(buildOriginPolicy({ serverUrl, nodeEnv: 'development' }).isAllowed('http://localhost:6274')).toBe(true);
    expect(buildOriginPolicy({ serverUrl, nodeEnv: 'production' }).isAllowed('http://localhost:6274')).toBe(false);
    expect(buildOriginPolicy({ serverUrl, nodeEnv: 'production' }).isAllowed('http://127.0.0.1:3000')).toBe(false);
  });

  it('env list replaces the defaults but keeps the own origin; supports wildcards and trailing slashes', () => {
    const p = buildOriginPolicy({
      serverUrl,
      nodeEnv: 'production',
      rawAllowedOrigins: ' https://app.example.com/ , https://*.claude.ai ',
    });
    expect(p.isAllowed('https://app.example.com')).toBe(true);
    expect(p.isAllowed('https://a.b.claude.ai')).toBe(true);
    expect(p.isAllowed('https://claude.ai')).toBe(false); // wildcard excludes apex
    expect(p.isAllowed('https://chatgpt.com')).toBe(false); // defaults replaced
    expect(p.isAllowed('https://mcp.nevent.ai')).toBe(true);
  });

  it('wildcards require the scheme and a bare origin (no path, credentials or look-alike hosts)', () => {
    const p = buildOriginPolicy({ serverUrl, nodeEnv: 'production', rawAllowedOrigins: 'https://*.claude.ai' });
    expect(p.isAllowed('http://a.claude.ai')).toBe(false);
    expect(p.isAllowed('https://a.claude.ai/path')).toBe(false);
    expect(p.isAllowed('https://user@a.claude.ai')).toBe(false);
    expect(p.isAllowed('https://aclaude.ai')).toBe(false);
    expect(p.isAllowed('https://a.claude.ai.evil.example')).toBe(false);
    expect(p.isAllowed('https://a.claude.ai:8443')).toBe(true);
  });

  it('`*` disables the check explicitly', () => {
    const p = buildOriginPolicy({ serverUrl, nodeEnv: 'production', rawAllowedOrigins: '*' });
    expect(p.allowAll).toBe(true);
    expect(p.isAllowed('https://anything.example')).toBe(true);
  });
});

describe('origin validation + CORS (wiring)', () => {
  it('no Origin header: request is served (server-to-server callers keep working)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    const { client } = await connect(baseUrl);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });

  it('disallowed Origin -> 403 on POST / and on the preflight', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    const post = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH(), Origin: 'https://evil.example' },
      body: rpc(1, 'initialize'),
    });
    expect(post.status).toBe(403);
    expect(post.headers.get('access-control-allow-origin')).toBeNull();

    const preflight = await fetch(baseUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.status).toBe(403);
  });

  it('allowed Origin: CORS reflects that origin (never *) and exposes Mcp-Session-Id', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    const preflight = await fetch(baseUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization,mcp-protocol-version',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://claude.ai');
    expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('mcp-protocol-version');

    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...AUTH(), Origin: 'https://chatgpt.com' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://chatgpt.com');
    expect(res.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
  });

  it("the server's own origin is allowed (login form post-back)", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    const res = await fetch(new URL('/authorize', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://mcp.example.test' },
      body: 'client_id=x',
    });
    expect(res.status).not.toBe(403);
  });

  it('login form POST with `Origin: null` (cross-site redirect) is tolerated only on /authorize', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    const login = await fetch(new URL('/authorize', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null' },
      body: 'client_id=x',
    });
    expect(login.status).not.toBe(403);
    const mcp = await fetch(baseUrl, { method: 'POST', headers: { ...MCP_HEADERS, ...AUTH(), Origin: 'null' }, body: rpc(1, 'ping') });
    expect(mcp.status).toBe(403);
  });

  it('/.well-known metadata stays CORS-open for any origin', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource']) {
      const res = await fetch(new URL(path, baseUrl), { headers: { Origin: 'https://some-web-client.example' } });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('access-control-allow-origin'), path).toBe('*');
    }
  });

  it('/.well-known discovery documents served by the app are CORS-open for any origin (GET and preflight)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { baseUrl } = await start();
    const paths = [
      '/.well-known/mcp-manifest.json',
      '/.well-known/mcp/server-card.json',
      '/.well-known/api-catalog',
      '/.well-known/ai-catalog.json',
    ];
    for (const path of paths) {
      const res = await fetch(new URL(path, baseUrl), { headers: { Origin: 'https://evil.example' } });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('access-control-allow-origin'), path).toBe('*');

      const preflight = await fetch(new URL(path, baseUrl), {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
      });
      expect(preflight.status, `${path} preflight`).toBeLessThan(300);
      expect(preflight.headers.get('access-control-allow-origin'), `${path} preflight`).toBe('*');
    }
  });

  it('MCP_ALLOWED_ORIGINS overrides the defaults', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MCP_ALLOWED_ORIGINS', 'https://app.example.com');
    const { baseUrl } = await start();
    const denied = await fetch(baseUrl, { method: 'POST', headers: { ...MCP_HEADERS, ...AUTH(), Origin: 'https://claude.ai' }, body: rpc(1, 'ping') });
    expect(denied.status).toBe(403);
    const ok = await fetch(baseUrl, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'POST' } });
    expect(ok.status).toBe(204);
  });

  it('localhost origin is allowed outside production and denied in production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const dev = await start();
    const devRes = await fetch(dev.baseUrl, { method: 'OPTIONS', headers: { Origin: 'http://localhost:6274', 'Access-Control-Request-Method': 'POST' } });
    expect(devRes.status).toBe(204);

    vi.stubEnv('NODE_ENV', 'production');
    const prod = await start();
    const prodRes = await fetch(prod.baseUrl, { method: 'OPTIONS', headers: { Origin: 'http://localhost:6274', 'Access-Control-Request-Method': 'POST' } });
    expect(prodRes.status).toBe(403);
  });
});
