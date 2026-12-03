/**
 * Hardening of the preview confirmation token (review fixes of PR #96): canonical parsing, the Idempotency-Key
 * derived from the verified MAC, fail-closed identity, secret-strength warnings and log redaction.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupChannels, parse, errorOf, tokenOf, TEST_SESSION_JWT } from './helpers/coverage-harness.js';
import {
  resetConfirmationKeyForTests,
  idempotencyKeyFromToken,
  checkConfirmationToken,
  issueConfirmationToken,
  type ConfirmationBinding,
} from '../tools/confirmation-token.js';
import { redactSensitiveFields } from '../tools/logging.js';
import { logger } from '../logger.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

const PREVIEW_URL = `${API}/campaigns/push-broadcasts/audience-preview`;
const SEND_URL = `${API}/campaigns/push-broadcasts`;
const push = { title: 'Puertas abiertas', message: 'Esta noche abrimos a las 22:00. ¡Te esperamos!' };
const routes = (size = 12840) => ({
  [`GET ${PREVIEW_URL}`]: { candidateUsers: size, appIdentifier: 'nevent', targetBundleId: 'es.nevent.app', blockers: [] },
  [`POST ${SEND_URL}`]: { campaignId: 'c', candidateUsers: size, status: 'QUEUED' },
});
const posts = (calls: Array<{ method: string }>) => calls.filter((c) => c.method === 'POST');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env['MCP_JWT_SECRET'];
  delete process.env['MCP_CONFIRMATION_SECRET'];
  resetConfirmationKeyForTests();
});

const binding: ConfirmationBinding = { tenantId: 't1', subject: 'u1', tool: 'nevent_send_push', params: { a: 1 }, facts: { audience: 10 } };

describe('canonical token parsing (W2)', () => {
  const now = 1_800_000_000_000;
  const token = issueConfirmationToken(binding, now);
  const [version, iat, macPart] = token.split('.') as [string, string, string];

  it('accepts the canonical token', () => {
    expect(checkConfirmationToken(token, binding, now + 1000)).toBeNull();
  });

  it('rejects trailing garbage in the issued-at (parseInt would ignore it)', () => {
    expect(checkConfirmationToken(`${version}.${iat}!z.${macPart}`, binding, now + 1000)).toBe('malformed');
    expect(checkConfirmationToken(`${version}.${iat}zz.${macPart}`, binding, now + 1000)).toBe('malformed');
  });

  it('rejects a non-canonical issued-at: leading zeros, upper case, empty', () => {
    expect(checkConfirmationToken(`${version}.0${iat}.${macPart}`, binding, now + 1000)).toBe('malformed');
    expect(checkConfirmationToken(`${version}.${iat.toUpperCase()}.${macPart}`, binding, now + 1000)).toBe('malformed');
    expect(checkConfirmationToken(`${version}..${macPart}`, binding, now + 1000)).toBe('malformed');
  });

  it('rejects a MAC whose unused low bits were altered (base64url decodes it to the same bytes)', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = macPart[42]!;
    // the 43rd char carries 4 bits and 2 unused ones: the 3 other spellings decode to the same 32 bytes
    const siblings = [0, 1, 2, 3].map((low) => alphabet[(alphabet.indexOf(last) & ~3) | low]!).filter((c) => c !== last);
    expect(siblings).toHaveLength(3);
    for (const c of siblings) {
      const forged = `${version}.${iat}.${macPart.slice(0, 42)}${c}`;
      expect(Buffer.from(forged.split('.')[2]!, 'base64url').equals(Buffer.from(macPart, 'base64url'))).toBe(true);
      expect(checkConfirmationToken(forged, binding, now + 1000)).toBe('malformed');
    }
  });

  it('rejects wrong length, wrong charset, extra parts and a wrong version', () => {
    expect(checkConfirmationToken(`${version}.${iat}.${macPart}A`, binding, now)).toBe('malformed');
    expect(checkConfirmationToken(`${version}.${iat}.${macPart.slice(0, 42)}+`, binding, now)).toBe('malformed');
    expect(checkConfirmationToken(`${version}.${iat}.${macPart}.1.2`, binding, now)).toBe('malformed');
    expect(checkConfirmationToken(`v2.${iat}.${macPart}`, binding, now)).toBe('malformed');
    expect(checkConfirmationToken(`${version}.${iat}`, binding, now)).toBe('malformed');
  });

  it('the Idempotency-Key is stable for the canonical token and refuses to derive from a non-canonical string', () => {
    const key = idempotencyKeyFromToken(token);
    expect(key).toMatch(/^mcp-[0-9a-f]{32}$/);
    expect(idempotencyKeyFromToken(token)).toBe(key);
    expect(() => idempotencyKeyFromToken(`${version}.${iat}!z.${macPart}`)).toThrow();
  });

  it('the push key comes from the MAC bytes: a retry with the same token reuses it, a new preview gets another', async () => {
    const { impl, calls } = routedFetch(routes());
    const { server } = setupChannels(impl);
    const first = tokenOf(await server.invoke('nevent_send_push', push))!;
    await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: first });
    await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: first });
    const keys = posts(calls).map((c) => (c as unknown as { headers: Record<string, string> }).headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toBe(idempotencyKeyFromToken(first));
  });

  it('a malleated token is refused by the tool and sends nothing', async () => {
    const { impl, calls } = routedFetch(routes());
    const { server } = setupChannels(impl);
    const good = tokenOf(await server.invoke('nevent_send_push', push))!;
    const [v, i, m, ...rest] = good.split('.');
    const forged = [v, `${i}!z`, m, ...rest].join('.');
    const result = await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: forged });
    expect(errorOf(result).message).toContain('not valid');
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('fail closed without identity (W3)', () => {
  const noSubject = `h.${Buffer.from(JSON.stringify({ tenantId: 't1' })).toString('base64url')}.s`;

  it('refuses a preview and a confirmed call when the session has no subject, and sends nothing', async () => {
    const { impl, calls } = routedFetch(routes());
    const { server } = setupChannels(impl, noSubject);
    const preview = errorOf(await server.invoke('nevent_send_push', push));
    expect(preview.code).toBe('confirmation_identity_unavailable');
    expect(preview.message).toContain('NOTHING WAS SENT');
    expect(tokenOf(await server.invoke('nevent_send_push', push))).toBeUndefined();
    const confirmed = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: 'v1.a.b' }));
    expect(confirmed.code).toBe('confirmation_identity_unavailable');
    expect(posts(calls)).toHaveLength(0);
  });

  it('refuses when the session has no tenant', async () => {
    const noTenant = `h.${Buffer.from(JSON.stringify({ sub: 'u1' })).toString('base64url')}.s`;
    const { impl, calls } = routedFetch(routes());
    const { server, dataClient } = setupChannels(impl, noTenant);
    dataClient.activeTenantId = undefined as never;
    expect(errorOf(await server.invoke('nevent_send_push', push)).code).toBe('confirmation_identity_unavailable');
    expect(posts(calls)).toHaveLength(0);
  });

  it('refuses the SMS resend too', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/campaigns/c1`]: { id: 'c1', name: 'C', status: 'EXECUTED', channel: 'SMS_ONLY' },
      [`GET ${API}/campaigns/c1/sms/resend-preview`]: { failedCount: 3, stuckQueuedCount: 0 },
    });
    const { server } = setupChannels(impl, noSubject);
    const e = errorOf(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED' }));
    expect(e.code).toBe('confirmation_identity_unavailable');
    expect(posts(calls)).toHaveLength(0);
  });

  it('refuses the template submission too', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/admin/whatsapp/templates/tpl1`]: { id: 'tpl1', status: 'DRAFT', name: 'n', category: 'UTILITY', language: 'es', bodyText: 'Hola' },
    });
    const { server } = setupChannels(impl, noSubject);
    const e = errorOf(await server.invoke('nevent_submit_whatsapp_template', { template_id: 'tpl1' }));
    expect(e.code).toBe('confirmation_identity_unavailable');
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('changed audience notice (suggestion 3)', () => {
  it('says "la audiencia ha cambiado (X → Y)" and still previews the new size', async () => {
    let size = 100;
    const r = routes();
    const { impl, calls } = routedFetch({ ...r, [`GET ${PREVIEW_URL}`]: () => ({ candidateUsers: size, blockers: [] }) });
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    size = 250;
    const stale = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token }));
    expect(stale.message).toContain('la audiencia ha cambiado (100 → 250)');
    expect(posts(calls)).toHaveLength(0);
  });

  it('a push token minted for audience X, presented when the audience is Y: fresh preview and token, the POST never runs', async () => {
    let size = 100;
    const r = routes();
    const { impl, calls } = routedFetch({ ...r, [`GET ${PREVIEW_URL}`]: () => ({ candidateUsers: size, blockers: [] }) });
    const { server } = setupChannels(impl);
    const oldToken = tokenOf(await server.invoke('nevent_send_push', push))!;
    size = 250;
    const stale = await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: oldToken });
    const e = errorOf(stale);
    expect(e.message).toContain('la audiencia ha cambiado (100 → 250)');
    const freshToken = tokenOf(stale)!;
    expect(freshToken).toBeTruthy();
    expect(freshToken).not.toBe(oldToken);
    expect(posts(calls)).toHaveLength(0);
    // the old token still does nothing; only the fresh one (bound to the new size) goes through
    errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: oldToken }));
    expect(posts(calls)).toHaveLength(0);
    await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: freshToken });
    expect(posts(calls)).toHaveLength(1);
  });

  it('says the SMS count changed when the target now has other numbers', async () => {
    let failed = 5;
    const { impl, calls } = routedFetch({
      [`GET ${API}/campaigns/c1`]: { id: 'c1', name: 'C', status: 'EXECUTED', channel: 'SMS_ONLY' },
      [`GET ${API}/campaigns/c1/sms/resend-preview`]: () => ({ failedCount: failed, stuckQueuedCount: 0 }),
    });
    const { server } = setupChannels(impl);
    const args = { campaign_id: 'c1', target: 'FAILED' };
    const token = tokenOf(await server.invoke('nevent_resend_sms', args))!;
    failed = 9;
    const e = errorOf(await server.invoke('nevent_resend_sms', { ...args, confirmed: true, confirmation_token: token }));
    expect(e.message).toContain('el recuento de SMS a reenviar ha cambiado (5 → 9)');
    expect(posts(calls)).toHaveLength(0);
  });

  it('does not claim an audience change when a parameter changed instead', async () => {
    const { impl } = routedFetch(routes());
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    const e = errorOf(await server.invoke('nevent_send_push', { ...push, message: 'Otro', confirmed: true, confirmation_token: token }));
    expect(e.message).not.toContain('la audiencia ha cambiado');
    expect(e.message).toContain('does not match');
  });

  it('a tampered hint is refused (the hint is covered by the MAC)', async () => {
    const { impl, calls } = routedFetch(routes());
    const { server } = setupChannels(impl);
    const good = tokenOf(await server.invoke('nevent_send_push', push))!;
    const parts = good.split('.');
    expect(parts).toHaveLength(4);
    const forged = [...parts.slice(0, 3), (Number.parseInt(parts[3]!, 36) + 1).toString(36)].join('.');
    const e = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: forged }));
    expect(e.message).not.toContain('la audiencia ha cambiado');
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('secret strength warnings (suggestion 2)', () => {
  it('warns once when MCP_CONFIRMATION_SECRET is shorter than 16 chars and says it falls back', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    process.env['MCP_CONFIRMATION_SECRET'] = 'zq9-weak';
    process.env['MCP_JWT_SECRET'] = 'j'.repeat(40);
    resetConfirmationKeyForTests();
    issueConfirmationToken(binding);
    issueConfirmationToken(binding);
    const messages = warn.mock.calls.map((c) => String(c[0]));
    expect(messages.filter((m) => m.includes('MCP_CONFIRMATION_SECRET'))).toHaveLength(1);
    expect(messages.join(' ')).toMatch(/falls back to MCP_JWT_SECRET/);
    expect(messages.join(' ')).not.toContain('zq9-weak');
  });

  it('warns when the derived MCP_JWT_SECRET is shorter than 32 chars', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    process.env['MCP_JWT_SECRET'] = 'j'.repeat(20);
    resetConfirmationKeyForTests();
    issueConfirmationToken(binding);
    expect(warn.mock.calls.map((c) => String(c[0])).join(' ')).toContain('MCP_JWT_SECRET is shorter than 32');
  });

  it('is quiet with a strong dedicated secret or a strong shared secret', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    process.env['MCP_CONFIRMATION_SECRET'] = 'd'.repeat(16);
    process.env['MCP_JWT_SECRET'] = 'weak';
    resetConfirmationKeyForTests();
    issueConfirmationToken(binding);
    expect(warn).not.toHaveBeenCalled();
    delete process.env['MCP_CONFIRMATION_SECRET'];
    process.env['MCP_JWT_SECRET'] = 'j'.repeat(32);
    resetConfirmationKeyForTests();
    issueConfirmationToken(binding);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('audit log redaction (W1)', () => {
  it('stores confirmation_token as [REDACTED] at any listed depth and keeps the rest', async () => {
    const out = redactSensitiveFields({ ...push, confirmed: true, confirmation_token: 'v1.abc.def' }, 'nevent_send_push');
    expect(out['confirmation_token']).toBe('[REDACTED]');
    expect(out['title']).toBe(push.title);
    expect(JSON.stringify(out)).not.toContain('v1.abc.def');
    const nested = redactSensitiveFields({ wrapper: { confirmation_token: 'v1.abc.def' } }, 'nevent_resend_sms');
    expect(JSON.stringify(nested)).not.toContain('v1.abc.def');
  });

  it('no other phase 3 tool parameter is named like a secret', async () => {
    const { server } = setupChannels(routedFetch({}).impl);
    for (const [tool, schema] of Object.entries(server.schemas)) {
      const secretish = Object.keys(schema).filter((k) => /secret|password|passcode|api_?key|credential|bearer|^token$|^jwt$/i.test(k));
      expect(secretish, tool).toEqual([]);
    }
    expect(TEST_SESSION_JWT).toBeTruthy();
  });
});
