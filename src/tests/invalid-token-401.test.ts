/**
 * Invalid / expired MCP access tokens must yield HTTP 401 with an RFC 6750
 * `WWW-Authenticate: Bearer error="invalid_token"` challenge (so clients such
 * as claude.ai and ChatGPT refresh the token), never HTTP 500.
 *
 * Regression: `NeventOAuthProvider.verifyAccessToken` used to rethrow the raw
 * `jsonwebtoken` error (`TokenExpiredError`, `JsonWebTokenError`), which the
 * SDK's `requireBearerAuth` does not recognise and maps to 500.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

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

import { createHttpApp } from '../transports/http.js';
import { TokenService } from '../auth/token-service.js';
import { NeventOAuthProvider } from '../auth/oauth-provider.js';
import type { OAuthStores } from '../auth/oauth-stores.js';

const SECRET = 'invalid-token-test-secret-invalid-token-test';
const RESOURCE_METADATA = 'https://mcp.example.test/.well-known/oauth-protected-resource';
const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
});

const CLAIMS = {
  sub: 'user-1', email: 'u@nevent.es', role: 'ADMIN', tenantId: 't1', clientId: 'c1',
  scopes: ['mcp:tools'], type: 'access_token',
};
const sign = (payload: object, secret = SECRET, opts: jwt.SignOptions = {}) =>
  jwt.sign(payload, secret, { algorithm: 'HS256', ...opts });

const validToken = () =>
  new TokenService(SECRET).generateAccessToken({
    userId: 'user-1', email: 'u@nevent.es', role: 'ADMIN', tenantId: 't1', clientId: 'c1', scopes: ['mcp:tools'],
  }).accessToken;

const expiredToken = () => sign({ ...CLAIMS, exp: Math.floor(Date.now() / 1000) - 3600 });

let server: Server | undefined;
let shutdown: (() => Promise<void>) | undefined;

async function start(): Promise<string> {
  const result = await createHttpApp({
    port: 0,
    mcpServerUrl: new URL('https://mcp.example.test'),
    jwtSecret: SECRET,
    mongoUri: 'mongodb://stub',
    neventApiUrl: 'http://stub-nev-api',
    dataApiUrl: 'http://stub-data-api',
  });
  shutdown = result.shutdown;
  server = await new Promise<Server>((resolve) => {
    const s = result.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

afterEach(async () => {
  await shutdown?.();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
  shutdown = undefined;
});

async function post(baseUrl: string, authorization: string) {
  return fetch(baseUrl, { method: 'POST', headers: { ...MCP_HEADERS, Authorization: authorization }, body: INIT_BODY });
}

function expectInvalidTokenChallenge(res: Response): void {
  expect(res.status).toBe(401);
  const challenge = res.headers.get('www-authenticate') ?? '';
  expect(challenge).toContain('Bearer error="invalid_token"');
  expect(challenge).toContain('error_description=');
  expect(challenge).toContain(`resource_metadata="${RESOURCE_METADATA}"`);
}

describe('POST / with an invalid access token', () => {
  const cases: Array<[string, () => string]> = [
    ['expired token', expiredToken],
    ['wrong-signature token', () => sign({ ...CLAIMS }, 'some-other-secret-some-other-secret-1', { expiresIn: '1h' })],
    ['malformed token', () => 'garbage'],
    ['token with the wrong type claim', () => sign({ ...CLAIMS, type: 'refresh_token' }, SECRET, { expiresIn: '1h' })],
    ['unsigned (alg none) token', () => {
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...CLAIMS, exp: Math.floor(Date.now() / 1000) - 60 })}.`;
    }],
  ];

  it.each(cases)('%s -> 401 invalid_token with resource_metadata', async (_name, make) => {
    const baseUrl = await start();
    expectInvalidTokenChallenge(await post(baseUrl, `Bearer ${make()}`));
  });

  it('does not echo the token in the response body or challenge', async () => {
    const baseUrl = await start();
    const tok = expiredToken();
    const res = await post(baseUrl, `Bearer ${tok}`);
    expect(await res.text()).not.toContain(tok);
    expect(res.headers.get('www-authenticate') ?? '').not.toContain(tok);
  });

  it('a valid token is still accepted', async () => {
    const baseUrl = await start();
    const res = await post(baseUrl, `Bearer ${validToken()}`);
    expect(res.status).toBe(200);
  });
});

describe('NeventOAuthProvider.verifyAccessToken', () => {
  const provider = () =>
    new NeventOAuthProvider({
      stores: {} as unknown as OAuthStores,
      tokenService: new TokenService(SECRET),
      neventApiUrl: 'https://api.test',
      mcpServerUrl: new URL('https://mcp.test'),
    });

  it('throws the SDK InvalidTokenError for an expired token', async () => {
    await expect(provider().verifyAccessToken(expiredToken())).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('throws InvalidTokenError for malformed and wrong-signature tokens', async () => {
    await expect(provider().verifyAccessToken('garbage')).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(
      provider().verifyAccessToken(sign({ ...CLAIMS }, 'some-other-secret-some-other-secret-1', { expiresIn: '1h' }))
    ).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('returns AuthInfo for a valid token', async () => {
    const info = await provider().verifyAccessToken(validToken());
    expect(info.clientId).toBe('c1');
    expect(info.scopes).toEqual(['mcp:tools']);
  });

  it('keeps genuine server errors as non-InvalidTokenError', async () => {
    const p = new NeventOAuthProvider({
      stores: {} as unknown as OAuthStores,
      tokenService: { verifyAccessToken: () => { throw new Error('boom'); } } as unknown as TokenService,
      neventApiUrl: 'https://api.test',
      mcpServerUrl: new URL('https://mcp.test'),
    });
    const err = await p.verifyAccessToken('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(InvalidTokenError);
  });
});
