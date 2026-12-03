/**
 * nevent_send_push, nevent_resend_sms, nevent_preview_channel_send, and the client changes they need
 * (Idempotency-Key header, the broadcast 429 body).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupChannels, parse, errorOf, status } from './helpers/coverage-harness.js';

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
    const out = parse(await server.invoke('nevent_send_push', { ...push, deeplink: '/tickets', confirmed: true })) as Json;
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ pushTitle: 'Puertas abiertas', message: push.message, pushDeeplink: '/tickets' });
    expect(post.headers['Idempotency-Key']).toMatch(/^mcp-[0-9a-f-]{36}$/);
    expect(post.headers['Authorization']).toBe('Bearer test-jwt');
    expect(out).toMatchObject({ done: true, campaign_id: 'camp9', recipients: 12840, status: 'QUEUED' });
  });

  it('every send gets its own Idempotency-Key', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience(), [`POST ${SEND_URL}`]: { campaignId: 'c', candidateUsers: 1, status: 'QUEUED' } });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_send_push', { ...push, confirmed: true });
    await server.invoke('nevent_send_push', { ...push, confirmed: true });
    const keys = calls.filter((c) => c.method === 'POST').map((c) => c.headers['Idempotency-Key']);
    expect(new Set(keys).size).toBe(2);
  });

  it('sends the optional image and web page when given', async () => {
    const { impl, calls } = routedFetch({ [`GET ${PREVIEW_URL}`]: audience(), [`POST ${SEND_URL}`]: { campaignId: 'c', candidateUsers: 1, status: 'QUEUED' } });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_send_push', { ...push, external_url: 'https://nevent.es/e/big-night', image_url: 'https://cdn.nevent.es/i.png', confirmed: true });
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
    const error = errorOf(await server.invoke('nevent_send_push', { ...push, confirmed: true }));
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
    const out = parse(await server.invoke('nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED', confirmed: true })) as Json;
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
