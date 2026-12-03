/**
 * nevent_send_push, nevent_resend_sms, nevent_preview_channel_send, and the client changes they need
 * (Idempotency-Key header, the broadcast 429 body).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupChannels, parse, errorOf, status, tokenOf, previewThenConfirm, TEST_SESSION_JWT } from './helpers/coverage-harness.js';
import { resetConfirmationKeyForTests, idempotencyKeyFromToken, CONFIRMATION_TTL_MS } from '../tools/confirmation-token.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const PREVIEW_URL = `${API}/campaigns/push-broadcasts/audience-preview`;
const SEND_URL = `${API}/campaigns/push-broadcasts`;

const audience = (extra: Json = {}): Json => ({
  candidateUsers: 12840,
  appIdentifier: 'nevent',
  targetBundleId: 'es.nevent.app',
  asOf: '2026-12-03T12:00:00Z',
  stale: false,
  blockers: [],
  lastBroadcastAt: '2026-11-20T09:00:00Z',
  ...extra,
});

const push = { title: 'Puertas abiertas', message: 'Esta noche abrimos a las 22:00. ¡Te esperamos!' };

describe('nevent_send_push', () => {
  it('without confirmed it sends nothing and shows the audience, the whole text and the consequence', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience() });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_send_push', push));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('ALL 12840 users');
    expect(error.message).toContain('Esta noche abrimos a las 22:00');
    expect(error.message).toContain('IMMEDIATELY');
    expect(error.message).toContain('debited credits');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('shows a 500-character message in full (the usual 120-character clip would hide most of it)', async () => {
    const long = `${'a'.repeat(250)}FINAL${'b'.repeat(240)}`;
    const { impl } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience() });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_send_push', { title: 't', message: long }));
    expect(error.message).toContain('FINAL');
    expect(error.message).toContain(long);
  });

  it('confirmed POSTs the broadcast with an Idempotency-Key and answers the queued campaign', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${PREVIEW_URL}`]: audience(),
      [`POST ${SEND_URL}`]: { campaignId: 'camp9', candidateUsers: 12840, status: 'QUEUED' },
    });
    const { server } = setupChannels(impl);
    const out = parse(await previewThenConfirm(server, 'nevent_send_push', { ...push, deeplink: '/tickets' })) as Json;
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ pushTitle: 'Puertas abiertas', message: push.message, pushDeeplink: '/tickets' });
    expect(post.headers['Idempotency-Key']).toMatch(/^mcp-[0-9a-f]{32}$/);
    expect(post.headers['Authorization']).toBe(`Bearer ${TEST_SESSION_JWT}`);
    expect(out).toMatchObject({ done: true, campaign_id: 'camp9', recipients: 12840, status: 'QUEUED' });
  });

  it('the same confirmation token always derives the same Idempotency-Key; other content gives another token and key', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience(), [`POST ${SEND_URL}`]: { campaignId: 'c', candidateUsers: 1, status: 'QUEUED' } });
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    // a model retrying the confirmed call after a client timeout: same token, same key
    await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token });
    await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token });
    const keys = calls.filter((c) => c.method === 'POST').map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toBe(idempotencyKeyFromToken(token));
    // different content: different token, different key
    const other = tokenOf(await server.invoke('nevent_send_push', { ...push, message: 'Otro texto' }))!;
    expect(other).not.toBe(token);
    await server.invoke('nevent_send_push', { ...push, message: 'Otro texto', confirmed: true, confirmation_token: other });
    const last = calls.filter((c) => c.method === 'POST').at(-1)!.headers['Idempotency-Key'];
    expect(last).not.toBe(keys[0]);
  });

  it('sends the optional image and web page when given', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience(), [`POST ${SEND_URL}`]: { campaignId: 'c', candidateUsers: 1, status: 'QUEUED' } });
    const { server } = setupChannels(impl);
    await previewThenConfirm(server, 'nevent_send_push', { ...push, external_url: 'https://nevent.es/e/big-night', image_url: 'https://cdn.nevent.es/i.png' });
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({ pushExternalUrl: 'https://nevent.es/e/big-night', pushImageUrl: 'https://cdn.nevent.es/i.png' });
  });

  it('refuses merge tags and a double destination before any call', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_send_push', { title: 'Hola {{name}}', message: 'x' })).code).toBe('merge_tags_not_allowed');
    expect(errorOf(await server.invoke('nevent_send_push', { title: 't', message: 'Hola {{name}}' })).code).toBe('merge_tags_not_allowed');
    expect(errorOf(await server.invoke('nevent_send_push', { ...push, deeplink: '/home', external_url: 'https://x.es' })).code).toBe('destination_conflict');
    expect(calls).toHaveLength(0);
  });

  it('a blocked broadcast says why, even with confirmed=true, and posts nothing', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience({ blockers: ['COOLDOWN'] }) });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true }));
    expect(error.code).toBe('push_blocked');
    expect(error.message).toContain('COOLDOWN');
    expect(error.message).toContain('NOTHING WAS SENT');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('INSUFFICIENT_CREDITS and an empty audience stop it too', async () => {
    const credits = routedFetch({ [`GET ${PREVIEW_URL}`]: audience({ blockers: ['INSUFFICIENT_CREDITS'] }) });
    expect(errorOf(await setupChannels(credits.impl).server.invoke('nevent_send_push', { ...push, confirmed: true })).message).toContain('INSUFFICIENT_CREDITS');
    const empty = routedFetch({ [`GET ${PREVIEW_URL}`]: audience({ candidateUsers: 0 }) });
    expect(errorOf(await setupChannels(empty.impl).server.invoke('nevent_send_push', { ...push, confirmed: true })).code).toBe('empty_audience');
  });

  it('the guard can still answer 429 at send time: blocker and retry-after reach the model', async () => {
    const { impl } = routedFetch({
      [`GET ${PREVIEW_URL}`]: audience(),
      [`POST ${SEND_URL}`]: status(429, { error: 'broadcast_rate_limited', blocker: 'HOURLY_LIMIT', retryAfterSeconds: 1800 }),
    });
    const { server } = setupChannels(impl);
    const error = errorOf(await previewThenConfirm(server, 'nevent_send_push', push));
    expect(error.type).toBe('rate_limit_error');
    expect(error.message).toContain('Retry after 1800 seconds');
    expect(error.message).toContain('HOURLY_LIMIT');
  });

  it('a plan without the app module (403) keeps the backend message', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: status(403, { message: 'Tu plan actual (STARTER) no incluye acceso a esta funcionalidad.' }) });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true }));
    expect(error.message).toContain('Tu plan actual');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('nevent_resend_sms', () => {
  const campaignUrl = `${API}/campaigns/c1`;
  const previewUrl = `${API}/campaigns/c1/sms/resend-preview`;
  const resendUrl = `${API}/campaigns/c1/sms/resend`;
  const campaign = (st = 'EXECUTED') => ({ id: 'c1', name: 'Recordatorio SMS', status: st, channel: 'SMS_ONLY', secret: 'x' });

  it('without confirmed it sends nothing and shows the campaign, the count and the credit consequence', async () => {
    const { impl, calls } = routedFetch({ [`GET ${campaignUrl}`]: campaign(), [`GET ${previewUrl}`]: { failedCount: 42, stuckQueuedCount: 3 } });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED' }));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('42 SMS');
    expect(error.message).toContain('Recordatorio SMS');
    expect(error.message).toContain('credits again');
    expect(error.message).toContain('opted out');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('counts the chosen target only', async () => {
    const { impl } = routedFetch({ [`GET ${campaignUrl}`]: campaign('STOPPED'), [`GET ${previewUrl}`]: { failedCount: 42, stuckQueuedCount: 3 } });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'UNDELIVERED_STUCK' })).message).toContain('3 SMS');
  });

  it('confirmed POSTs the target and answers queued and skipped', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${campaignUrl}`]: campaign(),
      [`GET ${previewUrl}`]: { failedCount: 42, stuckQueuedCount: 0 },
      [`POST ${resendUrl}`]: { enqueued: 40, skipped: 2 },
    });
    const { server } = setupChannels(impl);
    const out = parse(await previewThenConfirm(server, 'nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED' })) as Json;
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ target: 'FAILED' });
    expect(out).toMatchObject({ done: true, queued: 40, skipped: 2, target: 'FAILED' });
  });

  it('a campaign that is not finished is refused, even with confirmed', async () => {
    const { impl, calls } = routedFetch({ [`GET ${campaignUrl}`]: campaign('SCHEDULED') });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED', confirmed: true })).code).toBe('campaign_not_resendable');
    expect(calls).toHaveLength(1);
  });

  it('nothing to resend answers without asking for consent or posting', async () => {
    const { impl, calls } = routedFetch({ [`GET ${campaignUrl}`]: campaign(), [`GET ${previewUrl}`]: { failedCount: 0, stuckQueuedCount: 5 } });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED', confirmed: true })) as Json;
    expect(out.nothing_to_resend).toBe(true);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('another organization\'s campaign is a 404 and the id is encoded in the path', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/campaigns/a%2Fb`]: status(404, { message: 'Campaign not found' }) });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_resend_sms', { campaign_id: 'a/b', target: 'FAILED', confirmed: true })).type).toBe('not_found');
    expect(calls[0]!.url.pathname).toBe('/campaigns/a%2Fb');
  });
});

describe('nevent_preview_channel_send (READ)', () => {
  it('push_broadcast: audience, blockers and that no price is available; never sends', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience({ blockers: ['INSUFFICIENT_CREDITS'] }) });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_preview_channel_send', { kind: 'push_broadcast' })) as Json;
    expect(out).toMatchObject({ audience_size: 12840, app: 'nevent', can_send_now: false, blockers: ['INSUFFICIENT_CREDITS'], from_cache: false });
    expect(out.cost).toContain('Not available');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(JSON.stringify(out)).not.toContain('es.nevent.app');
  });

  it('push_broadcast: can_send_now when nothing blocks and there is an audience', async () => {
    const { impl } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience() });
    const { server } = setupChannels(impl);
    expect(parse(await server.invoke('nevent_preview_channel_send', { kind: 'push_broadcast' }))['can_send_now']).toBe(true);
  });

  it('sms_resend: the counts and whether the campaign allows a resend', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/campaigns/c1`]: { id: 'c1', name: 'SMS', status: 'SCHEDULED', channel: 'SMS_ONLY' },
      [`GET ${API}/campaigns/c1/sms/resend-preview`]: { failedCount: 4, stuckQueuedCount: 1 },
    });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_preview_channel_send', { kind: 'sms_resend', campaign_id: 'c1' })) as Json;
    expect(out).toMatchObject({ failed: 4, stuck_queued: 1, resend_allowed: false, campaign: { id: 'c1', name: 'SMS', status: 'SCHEDULED' } });
  });

  it('sms_resend needs campaign_id and push_broadcast refuses it', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_preview_channel_send', { kind: 'sms_resend' })).code).toBe('campaign_id_required');
    expect(errorOf(await server.invoke('nevent_preview_channel_send', { kind: 'push_broadcast', campaign_id: 'c1' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });
});


describe('preview confirmation token (push, SMS resend)', () => {
  const sendRoutes = (extra: Json = {}) => ({
    [`GET ${PREVIEW_URL}`]: audience(),
    [`POST ${SEND_URL}`]: { campaignId: 'c', candidateUsers: 12840, status: 'QUEUED' },
    ...extra,
  });
  const posts = (calls: Array<{ method: string }>) => calls.filter((c) => c.method === 'POST');

  afterEach(() => {
    vi.useRealTimers();
    delete process.env['MCP_JWT_SECRET'];
    delete process.env['MCP_CONFIRMATION_SECRET'];
    resetConfirmationKeyForTests();
  });

  it('the preview carries a token and tells the model to send it back with confirmed=true', async () => {
    const { impl } = routedFetch(sendRoutes());
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_send_push', push));
    expect(error.message).toMatch(/confirmed=true and confirmation_token="v1\.[0-9a-z]+\.[A-Za-z0-9_-]{43}(\.[0-9a-z]+)?"/);
    expect(error.message).toContain('10 minutes');
  });

  it('confirmed=true on the very first call (no token) sends nothing and answers a preview with a token', async () => {
    const { impl, calls } = routedFetch(sendRoutes());
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true }));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('without a confirmation_token');
    expect(tokenOf(await server.invoke('nevent_send_push', { ...push, confirmed: true }))).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
  });

  it('a garbage or foreign token is refused', async () => {
    const { impl, calls } = routedFetch(sendRoutes());
    const { server } = setupChannels(impl);
    for (const bad of ['nope', 'v1.zzz.AAAA', `v1.${Date.now().toString(36)}.${'A'.repeat(43)}`]) {
      const error = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: bad }));
      expect(error.code).toBe('confirmation_required');
    }
    expect(posts(calls)).toHaveLength(0);
  });

  it('a token for other content does not authorise this one (parameters are bound)', async () => {
    const { impl, calls } = routedFetch(sendRoutes());
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    const error = errorOf(await server.invoke('nevent_send_push', { ...push, message: 'Texto distinto al que vio el usuario', confirmed: true, confirmation_token: token }));
    expect(error.message).toContain('does not match');
    expect(posts(calls)).toHaveLength(0);
  });

  it('refuses when the audience changed since the preview and answers a new preview for the new size', async () => {
    let size = 12840;
    const { impl, calls } = routedFetch(sendRoutes({ [`GET ${PREVIEW_URL}`]: () => audience({ candidateUsers: size }) }));
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    size = 12841;
    const stale = await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token });
    const error = errorOf(stale);
    expect(error.message).toContain('ALL 12841 users');
    expect(error.message).toContain('la audiencia ha cambiado (12840 → 12841)');
    expect(posts(calls)).toHaveLength(0);
    // the new token works
    const fresh = tokenOf(stale)!;
    expect(fresh).not.toBe(token);
    expect(parse(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: fresh }))).toMatchObject({ done: true });
    expect(posts(calls)).toHaveLength(1);
  });

  it('expires after 10 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    const { impl, calls } = routedFetch(sendRoutes());
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    vi.setSystemTime(Date.now() + CONFIRMATION_TTL_MS - 1000);
    expect(parse(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token }))).toMatchObject({ done: true });
    vi.setSystemTime(Date.now() + 2000);
    const error = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token }));
    expect(error.message).toContain('expired');
    expect(posts(calls)).toHaveLength(1);
  });

  it('is bound to the user and the tenant: a token of another session is refused', async () => {
    const jwt = (claims: Json) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    const a = routedFetch(sendRoutes());
    const sessionA = setupChannels(a.impl, jwt({ sub: 'user-a', tenantId: 't1' }));
    const token = tokenOf(await sessionA.server.invoke('nevent_send_push', push))!;
    const b = routedFetch(sendRoutes());
    const sessionB = setupChannels(b.impl, jwt({ sub: 'user-b', tenantId: 't1' }));
    expect(errorOf(await sessionB.server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token })).message).toContain('does not match');
    const c = routedFetch(sendRoutes());
    const sessionC = setupChannels(c.impl, jwt({ sub: 'user-a', tenantId: 't1' }));
    sessionC.dataClient.activeTenantId = 't2'; // the same user after switching organization
    expect(errorOf(await sessionC.server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token })).message).toContain('does not match');
    expect(posts(b.calls)).toHaveLength(0);
    expect(posts(c.calls)).toHaveLength(0);
  });

  it('is bound to the tool: a push token does not confirm an SMS resend', async () => {
    const { impl, calls } = routedFetch({
      ...sendRoutes(),
      [`GET ${API}/campaigns/c1`]: { id: 'c1', name: 'SMS', status: 'EXECUTED', channel: 'SMS_ONLY' },
      [`GET ${API}/campaigns/c1/sms/resend-preview`]: { failedCount: 5, stuckQueuedCount: 0 },
      [`POST ${API}/campaigns/c1/sms/resend`]: { enqueued: 5, skipped: 0 },
    });
    const { server } = setupChannels(impl);
    const token = tokenOf(await server.invoke('nevent_send_push', push))!;
    expect(errorOf(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED', confirmed: true, confirmation_token: token })).code).toBe('confirmation_required');
    expect(posts(calls)).toHaveLength(0);
  });

  it('works across processes when a shared secret is configured, and fails safe without one', async () => {
    process.env['MCP_JWT_SECRET'] = 'shared-secret-of-the-deployment-0123456789';
    resetConfirmationKeyForTests();
    const first = routedFetch(sendRoutes());
    const token = tokenOf(await setupChannels(first.impl).server.invoke('nevent_send_push', push))!;
    // "another task": same secret, key derived again from scratch
    resetConfirmationKeyForTests();
    const second = routedFetch(sendRoutes());
    expect(parse(await setupChannels(second.impl).server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token }))).toMatchObject({ done: true });
    // another deployment secret: refused (a new preview, nothing sent)
    process.env['MCP_JWT_SECRET'] = 'a-different-secret-0123456789abcdef';
    resetConfirmationKeyForTests();
    const third = routedFetch(sendRoutes());
    expect(errorOf(await setupChannels(third.impl).server.invoke('nevent_send_push', { ...push, confirmed: true, confirmation_token: token })).code).toBe('confirmation_required');
    expect(posts(third.calls)).toHaveLength(0);
  });

  it('a timeout or network failure of the send answers UNKNOWN OUTCOME (push), with the check to do before retrying', async () => {
    const { impl } = routedFetch(sendRoutes({ [`POST ${SEND_URL}`]: () => { throw new Error('The operation was aborted due to timeout'); } }));
    const { server } = setupChannels(impl);
    const error = errorOf(await previewThenConfirm(server, 'nevent_send_push', push));
    expect(error.code).toBe('outcome_unknown');
    expect(error.message).toContain('MAY HAVE BEEN SENT');
    expect(error.message).toContain('Puede que se haya enviado');
    expect(error.message).toContain('nevent_get_campaign_metrics');
    expect(error.message).toContain('no reintentes a ciegas');
    expect(error.message).not.toMatch(/v1\.[0-9a-z]+\.[A-Za-z0-9_-]{43}/);
  });

  it('a 5xx of the send is also an unknown outcome, but a 4xx refusal is not', async () => {
    const down = routedFetch(sendRoutes({ [`POST ${SEND_URL}`]: status(504, { message: 'Gateway timeout' }) }));
    expect(errorOf(await previewThenConfirm(setupChannels(down.impl).server, 'nevent_send_push', push)).code).toBe('outcome_unknown');
    const refused = routedFetch(sendRoutes({ [`POST ${SEND_URL}`]: status(400, { message: 'Invalid deeplink' }) }));
    expect(errorOf(await previewThenConfirm(setupChannels(refused.impl).server, 'nevent_send_push', push)).code).not.toBe('outcome_unknown');
  });

  describe('SMS resend', () => {
    const campaignUrl = `${API}/campaigns/c1`;
    const previewUrl = `${API}/campaigns/c1/sms/resend-preview`;
    const resendUrl = `${API}/campaigns/c1/sms/resend`;
    const args = { campaign_id: 'c1', target: 'FAILED' } as const;
    const campaign = { id: 'c1', name: 'SMS', status: 'EXECUTED', channel: 'SMS_ONLY' };

    it('confirmed without a token never resends', async () => {
      const { impl, calls } = routedFetch({ [`GET ${campaignUrl}`]: campaign, [`GET ${previewUrl}`]: { failedCount: 42, stuckQueuedCount: 0 }, [`POST ${resendUrl}`]: { enqueued: 42, skipped: 0 } });
      const { server } = setupChannels(impl);
      expect(errorOf(await server.invoke('nevent_resend_sms', { ...args, confirmed: true })).message).toContain('without a confirmation_token');
      expect(posts(calls)).toHaveLength(0);
    });

    it('refuses when the count changed since the preview and shows the new count', async () => {
      let failed = 42;
      const { impl, calls } = routedFetch({ [`GET ${campaignUrl}`]: campaign, [`GET ${previewUrl}`]: () => ({ failedCount: failed, stuckQueuedCount: 0 }), [`POST ${resendUrl}`]: { enqueued: 1, skipped: 0 } });
      const { server } = setupChannels(impl);
      const token = tokenOf(await server.invoke('nevent_resend_sms', args))!;
      failed = 7;
      const error = errorOf(await server.invoke('nevent_resend_sms', { ...args, confirmed: true, confirmation_token: token }));
      expect(error.message).toContain('7 SMS');
      expect(posts(calls)).toHaveLength(0);
    });

    it('a retry of the same confirmed call after the resend went through is refused (the counts moved)', async () => {
      let failed = 42;
      const { impl, calls } = routedFetch({ [`GET ${campaignUrl}`]: campaign, [`GET ${previewUrl}`]: () => ({ failedCount: failed, stuckQueuedCount: 0 }), [`POST ${resendUrl}`]: () => { failed = 0; return { enqueued: 42, skipped: 0 }; } });
      const { server } = setupChannels(impl);
      const token = tokenOf(await server.invoke('nevent_resend_sms', args))!;
      expect(parse(await server.invoke('nevent_resend_sms', { ...args, confirmed: true, confirmation_token: token }))).toMatchObject({ done: true, queued: 42 });
      expect(parse(await server.invoke('nevent_resend_sms', { ...args, confirmed: true, confirmation_token: token }))).toMatchObject({ nothing_to_resend: true });
      expect(posts(calls)).toHaveLength(1);
    });

    it('a timeout answers UNKNOWN OUTCOME and says to check before retrying', async () => {
      const { impl } = routedFetch({ [`GET ${campaignUrl}`]: campaign, [`GET ${previewUrl}`]: { failedCount: 42, stuckQueuedCount: 0 }, [`POST ${resendUrl}`]: () => { throw new Error('timeout'); } });
      const { server } = setupChannels(impl);
      const error = errorOf(await previewThenConfirm(server, 'nevent_resend_sms', args));
      expect(error.code).toBe('outcome_unknown');
      expect(error.message).toContain('nevent_get_campaign_metrics');
      expect(error.message).toContain('no reintentes a ciegas');
    });

    it('its description documents the token flow and the unknown outcome', async () => {
      const { impl } = routedFetch({});
      const { server } = setupChannels(impl);
      expect(server.descriptions['nevent_resend_sms']).toContain('confirmation_token');
      expect(server.descriptions['nevent_resend_sms']).toContain('UNKNOWN');
      expect(server.descriptions['nevent_send_push']).toContain('confirmation_token');
      expect(server.descriptions['nevent_send_push']).toContain('UNKNOWN');
    });
  });
});

describe('nevent_preview_channel_send performs no write', () => {
  it('only GETs, for both kinds, and never produces a confirmation token', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${PREVIEW_URL}`]: audience(),
      [`GET ${API}/campaigns/c1`]: { id: 'c1', name: 'SMS', status: 'EXECUTED', channel: 'SMS_ONLY' },
      [`GET ${API}/campaigns/c1/sms/resend-preview`]: { failedCount: 4, stuckQueuedCount: 1 },
    });
    const { server } = setupChannels(impl);
    const push = await server.invoke('nevent_preview_channel_send', { kind: 'push_broadcast' });
    const sms = await server.invoke('nevent_preview_channel_send', { kind: 'sms_resend', campaign_id: 'c1' });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(JSON.stringify([parse(push), parse(sms)])).not.toContain('confirmation_token');
  });
});
