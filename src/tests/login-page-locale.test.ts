/**
 * Login page language: Spanish by default, English when Accept-Language asks
 * for it. Same form fields and flow in both; every dynamic value is escaped.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

vi.mock('../auth/oauth-stores.js', () => ({
  createOAuthStores: async () => ({
    clients: {
      getClient: async (id: string) =>
        id === 'c1'
          ? { client_id: 'c1', client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }
          : undefined,
      registerClient: async (c: unknown) => c,
    },
    authCodes: { save: async () => undefined },
    refreshTokens: {},
    mongoClient: { close: async () => undefined },
  }),
}));

import { renderLoginPage, resolveLoginLocale, type LoginPageParams } from '../auth/login-page.js';
import { createHttpApp } from '../transports/http.js';

const base: LoginPageParams = {
  clientId: 'c1',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  responseType: 'code',
  codeChallenge: 'abc',
  codeChallengeMethod: 'S256',
  state: 's',
  clientName: 'Claude',
};

describe('resolveLoginLocale', () => {
  it('defaults to Spanish when the header is missing, empty or lists neither language', () => {
    expect(resolveLoginLocale(undefined)).toBe('es');
    expect(resolveLoginLocale('')).toBe('es');
    expect(resolveLoginLocale('fr-FR,fr;q=0.9,de;q=0.8')).toBe('es');
    expect(resolveLoginLocale('*')).toBe('es');
    expect(resolveLoginLocale('garbage;;;')).toBe('es');
  });
  it('picks the supported language with the highest q', () => {
    expect(resolveLoginLocale('en-US,en;q=0.9,es;q=0.8')).toBe('en');
    expect(resolveLoginLocale('es-ES,es;q=0.9,en;q=0.5')).toBe('es');
    expect(resolveLoginLocale('en;q=0.4, es;q=0.9')).toBe('es');
    expect(resolveLoginLocale('fr, en;q=0.8')).toBe('en');
    expect(resolveLoginLocale('EN-gb')).toBe('en');
  });
  it('ignores languages with q=0 and ties go to the first listed', () => {
    expect(resolveLoginLocale('en;q=0, es')).toBe('es');
    expect(resolveLoginLocale('en, es')).toBe('en');
  });
});

describe('renderLoginPage', () => {
  it('is Spanish by default', () => {
    const html = renderLoginPage(base);
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('Conectar Nevent con Claude');
    expect(html).toContain('Inicia sesión con tu cuenta de Nevent');
    expect(html).toContain('Correo electrónico');
    expect(html).toContain('Contraseña');
    expect(html).toContain('>Iniciar sesión</button>');
    expect(html).toContain('¿No tienes cuenta?');
    expect(html).not.toContain('Sign in');
  });

  it('is English when asked', () => {
    const html = renderLoginPage({ ...base, locale: 'en' });
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('Connect Nevent with Claude');
    expect(html).toContain('>Sign in</button>');
    expect(html).toContain('Email address');
    expect(html).toContain('Don&#39;t have an account?');
  });

  it('keeps the same form fields and flow in both languages', () => {
    const fields = (html: string): string[] =>
      [...html.matchAll(/<input[^>]*name="([^"]+)"/g)].map((m) => m[1]!).sort();
    const es = renderLoginPage({ ...base, locale: 'es', scope: 'mcp:tools', resource: 'https://mcp.nevent.ai' });
    const en = renderLoginPage({ ...base, locale: 'en', scope: 'mcp:tools', resource: 'https://mcp.nevent.ai' });
    expect(fields(es)).toEqual(fields(en));
    expect(fields(es)).toEqual(
      ['client_id', 'code_challenge', 'code_challenge_method', 'email', 'password', 'redirect_uri', 'resource', 'response_type', 'scope', 'state'].sort()
    );
    for (const html of [es, en]) {
      expect(html).toContain('<form method="POST" action="/authorize"');
      expect(html).toContain('type="email"');
      expect(html).toContain('type="password"');
    }
  });

  it('localises the error banner and the register prompt', () => {
    const es = renderLoginPage({ ...base, errorCode: 'invalid_credentials', showRegisterPrompt: true });
    expect(es).toContain('Correo o contraseña incorrectos');
    expect(es).toContain('crea una cuenta en admin.nevent.es');
    const en = renderLoginPage({ ...base, locale: 'en', errorCode: 'missing_credentials' });
    expect(en).toContain('Email and password are required.');
  });

  it('escapes the client name, the error text and every hidden field', () => {
    const evil = `"><script>alert(1)</script>'`;
    const html = renderLoginPage({
      ...base,
      clientName: evil,
      clientId: evil,
      redirectUri: evil,
      state: evil,
      errorMessage: evil,
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toMatch(/value="[^"]*"><script/);
  });
});

describe('GET/POST /authorize (wiring)', () => {
  let server: Server;
  let baseUrl: string;
  let shutdown: () => Promise<void>;

  beforeAll(async () => {
    const result = await createHttpApp({
      port: 0,
      mcpServerUrl: new URL('http://localhost'),
      jwtSecret: 'login-locale-test-secret-login-locale-test',
      mongoUri: 'mongodb://stub',
      neventApiUrl: 'http://127.0.0.1:1',
      dataApiUrl: 'http://127.0.0.1:1',
    });
    shutdown = result.shutdown;
    await new Promise<void>((resolve) => {
      server = result.app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const query =
    '?client_id=c1&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&response_type=code' +
    '&code_challenge=Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFy&code_challenge_method=S256&state=xyz';

  it('serves Spanish without Accept-Language, English when the browser prefers it', async () => {
    const es = await fetch(`${baseUrl}/authorize${query}`);
    expect(es.status).toBe(200);
    expect(es.headers.get('content-language')).toBe('es');
    expect(es.headers.get('vary')).toContain('Accept-Language');
    expect(await es.text()).toContain('Iniciar sesión');

    const en = await fetch(`${baseUrl}/authorize${query}`, { headers: { 'Accept-Language': 'en-GB,en;q=0.9' } });
    expect(en.headers.get('content-language')).toBe('en');
    expect(await en.text()).toContain('Sign in');
  });

  it('POST with wrong credentials re-renders the page with a localised error', async () => {
    const form = (extra: Record<string, string>) =>
      new URLSearchParams({
        client_id: 'c1',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        ...extra,
      });
    const missing = await fetch(`${baseUrl}/authorize`, { method: 'POST', body: form({ email: 'a@b.es' }) });
    expect(await missing.text()).toContain('El correo y la contraseña son obligatorios.');

    const invalidEn = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      headers: { 'Accept-Language': 'en' },
      body: form({ email: 'a@b.es', password: 'nope' }),
    });
    expect(await invalidEn.text()).toContain('Invalid email or password');
  });
});
