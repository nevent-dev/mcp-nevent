/**
 * nevent_campaign_action: endpoints, confirmation, parameter rules, errors.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupOps, parse, errorOf, status } from './helpers/coverage-harness.js';

// The suite runs with the default READ_ONLY operation mode: let the handlers run so their HTTP shape
// is tested. The gating itself is pinned in ops-policy.test.ts with the real guard.
vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const CID = '64f3a1b2c8e94d001e2a7f3c';
const CAMPAIGN = { id: CID, name: 'Summer', status: 'SCHEDULED', channel: 'EMAIL_ONLY', scheduledTime: '2026-12-20T10:00:00', secret: 'x' };

const future = () => new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();

describe('nevent_campaign_action: no confirmation needed', () => {
  it('pause POSTs /actions/pause and returns only the state change', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/campaigns/${CID}/actions/pause`]: { campaignId: CID, status: 'PAUSED', message: 'Paused', httpStatus: 'OK', internal: 1 },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'pause' })) as Json;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers['Authorization']).toBe('Bearer test-jwt');
    expect(out).toMatchObject({ done: true, action: 'pause', campaignId: CID, status: 'PAUSED', message: 'Paused' });
    expect(out).not.toHaveProperty('internal');
    expect(out).not.toHaveProperty('httpStatus');
  });

  it('clone POSTs the optional name and projects the new draft', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/campaigns/${CID}/actions/clone`]: { ...CAMPAIGN, id: 'new1', status: 'DRAFT', name: 'Copy' },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'clone', name: 'Copy' })) as Json;
    expect(calls[0]!.body).toEqual({ name: 'Copy' });
    expect(out.campaign).toEqual({ id: 'new1', name: 'Copy', status: 'DRAFT', channel: 'EMAIL_ONLY', scheduledTime: '2026-12-20T10:00:00' });
  });

  it('clone without a name sends no body', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/campaigns/${CID}/actions/clone`]: CAMPAIGN });
    const { server } = setupOps(impl);
    await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'clone' });
    expect(calls[0]!.body).toBeUndefined();
  });
});

describe('nevent_campaign_action: confirmation', () => {
  it.each(['cancel', 'stop'] as const)('%s without confirmed changes nothing and shows the campaign', async (action) => {
    const { impl, calls } = routedFetch({ [`GET ${API}/campaigns/${CID}`]: CAMPAIGN });
    const { server } = setupOps(impl);
    const result = await server.invoke('nevent_campaign_action', { campaign_id: CID, action });
    const error = errorOf(result);
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('NOTHING WAS CHANGED');
    expect(error.message).toContain('Summer');
    expect(error.message).not.toContain('"secret"');
    // only the read happened
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('confirmed=true executes cancel', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/campaigns/${CID}/actions/cancel`]: { ...CAMPAIGN, status: 'CANCELLED' } });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'cancel', confirmed: true })) as Json;
    expect(out.campaign.status).toBe('CANCELLED');
    expect(calls.map((c) => c.method)).toEqual(['POST']);
  });

  it('confirmed=true executes stop with the reason', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/campaigns/${CID}/actions/stop`]: { campaignId: CID, status: 'STOPPED', message: 'Stopped' },
    });
    const { server } = setupOps(impl);
    const out = parse(
      await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'stop', reason: 'wrong audience', confirmed: true })
    ) as Json;
    expect(calls[0]!.body).toEqual({ reason: 'wrong audience' });
    expect(out.status).toBe('STOPPED');
  });

  it('reschedule sends the instant in UTC and needs confirmation (a paused campaign is resumed by it)', async () => {
    const when = future();
    const { impl, calls } = routedFetch({
      [`GET ${API}/campaigns/${CID}`]: { ...CAMPAIGN, status: 'PAUSED' },
      [`POST ${API}/campaigns/${CID}/actions/reschedule`]: { ...CAMPAIGN, status: 'SCHEDULED' },
    });
    const { server } = setupOps(impl);
    const refused = errorOf(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'reschedule', scheduled_time: when }));
    expect(refused.code).toBe('confirmation_required');
    expect(refused.message).toContain('WILL be sent');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);

    const withOffset = new Date(Date.now() + 5 * 24 * 3600 * 1000);
    const local = withOffset.toISOString().replace('Z', '+02:00'); // same wall clock, other zone: instant shifts
    const out = parse(
      await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'reschedule', scheduled_time: local, confirmed: true })
    ) as Json;
    expect(out.done).toBe(true);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ scheduledTime: new Date(local).toISOString() });
  });

  it('a wrong campaign id is a 404 on the read, before asking anyone for consent', async () => {
    const { impl } = routedFetch({ [`GET ${API}/campaigns/${CID}`]: status(404, { message: 'Campaign not found' }) });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'cancel' }));
    expect(error.type).toBe('not_found');
  });
});

describe('nevent_campaign_action: parameter rules and errors', () => {
  it('reschedule needs a future scheduled_time', async () => {
    const { impl } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'reschedule' })).code).toBe('scheduled_time_required');
    expect(
      errorOf(
        await server.invoke('nevent_campaign_action', {
          campaign_id: CID,
          action: 'reschedule',
          scheduled_time: '2020-01-01T00:00:00Z',
          confirmed: true,
        })
      ).code
    ).toBe('scheduled_time_in_past');
  });

  it('rejects params that belong to another action', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'pause', reason: 'x' }));
    expect(error.code).toBe('param_not_applicable');
    expect(error.param).toBe('reason');
    expect(calls).toHaveLength(0);
  });

  it('maps the backend refusal of an invalid transition (409) and a missing role (403)', async () => {
    const { impl } = routedFetch({
      [`POST ${API}/campaigns/${CID}/actions/pause`]: status(409, { message: 'Campaign cannot be paused', campaignId: CID }),
    });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'pause' }));
    expect(error.message).toContain('cannot be paused');

    const forbidden = routedFetch({ [`POST ${API}/campaigns/${CID}/actions/pause`]: status(403, { message: 'Forbidden' }) });
    const s2 = setupOps(forbidden.impl);
    const denied = errorOf(await s2.server.invoke('nevent_campaign_action', { campaign_id: CID, action: 'pause' }));
    expect(denied.code).toBe('forbidden');
    expect(denied.message).toContain('Admin or Owner');
  });

  it('url-encodes the campaign id', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    await server.invoke('nevent_campaign_action', { campaign_id: 'a/b', action: 'pause' });
    expect(calls[0]!.url.pathname).toBe('/campaigns/a%2Fb/actions/pause');
  });
});
