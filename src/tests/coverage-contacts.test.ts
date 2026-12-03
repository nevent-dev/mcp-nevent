/**
 * nevent_search_contacts, nevent_get_contact, nevent_fan_stats.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { getToolOperationType } from '../config/operation-mode.js';
import { API, DATA, USER_ID, routedFetch, setupCoverage, parse, errorOf, status, dataEnvelope } from './helpers/coverage-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

describe('contact tools: registration', () => {
  it('are READ, read-only and carry "Also known as"', () => {
    const { server } = setupCoverage(routedFetch({}).impl);
    for (const t of ['nevent_search_contacts', 'nevent_get_contact', 'nevent_fan_stats']) {
      expect(getToolOperationType(t)).toBe('READ');
      expect(server.annotations[t]).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      expect(server.descriptions[t]).toMatch(/Also known as/);
    }
  });
});

describe('nevent_search_contacts', () => {
  it('calls /users/search?criteria and projects the previews', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/users/search`]: [{ id: USER_ID, name: 'Ana', surname1: 'G', fullName: 'Ana G', email: 'a@x.com', phone: '+34', secret: 'no' }],
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_search_contacts', { query: 'ana' })) as Json;
    expect(calls[0]!.url.searchParams.get('criteria')).toBe('ana');
    expect(out.count).toBe(1);
    expect(out.contacts[0]).toEqual({ id: USER_ID, name: 'Ana', surname1: 'G', fullName: 'Ana G', email: 'a@x.com', phone: '+34' });
  });
});

describe('nevent_get_contact', () => {
  it('profile returns an allow-list: no fiscal id, birth date or social handles', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/users/${USER_ID}`]: {
        id: USER_ID,
        name: 'Ana',
        email: 'a@x.com',
        fiscalId: '12345678Z',
        birthDate: '1990-01-01T00:00:00',
        instagram: '@ana',
        linkedIn: 'ana',
        emailEnabled: true,
        labels: ['VIP'],
        customFields: [{ propertyDefinitionId: 'p1', rawValue: 'rock', typedValue: 'rock' }],
        events: [{ id: 'e1' }, { id: 'e2' }],
      },
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID }))['data'] as Json;
    expect(data.name).toBe('Ana');
    expect(data.labels).toEqual(['VIP']);
    expect(data.eventsCount).toBe(2);
    expect(data.customFields.items[0]).toEqual({ propertyDefinitionId: 'p1', rawValue: 'rock' });
    const text = JSON.stringify(data);
    for (const hidden of ['12345678Z', '1990-01-01', '@ana', 'linkedIn']) expect(text).not.toContain(hidden);
  });

  it('purchases are capped at 50, projected and never expose payment secrets', async () => {
    const purchases = Array.from({ length: 60 }, (_, i) => ({
      id: `p${i}`,
      eventName: 'E',
      state: 'COMPLETE',
      totalPrice: 100,
      stripePaymentIntentClientSecret: 'cs_secret',
      tickets: [{}, {}],
    }));
    const { impl, calls } = routedFetch({ [`GET ${API}/users/${USER_ID}/purchases`]: purchases });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'purchases' }))['data'] as Json;
    expect(calls[0]!.url.pathname).toBe(`/users/${USER_ID}/purchases`);
    expect(data.items).toHaveLength(50);
    expect(data.total).toBe(60);
    expect(data.truncated).toBe(true);
    expect(data.items[0].ticketCount).toBe(2);
    expect(JSON.stringify(data)).not.toContain('cs_secret');
  });

  it('events are projected to name and dates', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/users/${USER_ID}/events`]: [{ id: 'e1', description: { name: 'Fest', passphrase: 'x' }, venue: { startDate: 's', location: { name: 'Arena' } }, tickets: [{}] }],
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'events' }))['data'] as Json;
    expect(data.items[0]).toMatchObject({ id: 'e1', name: 'Fest', startDate: 's', location: 'Arena' });
    expect(JSON.stringify(data)).not.toContain('passphrase');
  });

  it('event_activity overview passes the filters; a row needs snapshot_token', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/users/${USER_ID}/event-activity`]: { snapshotToken: 'tok', page: { items: [] } },
      [`GET ${API}/users/${USER_ID}/event-activity/rows/ROW1`]: { row: { rowKey: 'ROW1' } },
    });
    const { server } = setupCoverage(impl);
    await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'event_activity', activity_query: 'fest', kind: 'EDITION', year: '2026', page_size: 10 });
    const q = calls[0]!.url.searchParams;
    expect([q.get('q'), q.get('kind'), q.get('year'), q.get('size'), q.get('page')]).toEqual(['fest', 'EDITION', '2026', '10', '0']);

    expect(errorOf(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'event_activity', row_key: 'ROW1' })).param).toBe('snapshot_token');
    await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'event_activity', row_key: 'ROW1', snapshot_token: 'tok' });
    expect(calls.at(-1)!.url.pathname).toBe(`/users/${USER_ID}/event-activity/rows/ROW1`);
    expect(calls.at(-1)!.url.searchParams.get('snapshotToken')).toBe('tok');
  });

  it.each([
    ['ACTIVITY_DISABLED', 404, /not enabled/],
    ['CONTACT_PROFILES_UNPUBLISHED', 503, /published/],
    ['AUTHORITY_CHANGED', 401, /reconnect/i],
  ])('event_activity explains %s', async (code, httpStatus, pattern) => {
    const { impl } = routedFetch({ [`GET ${API}/users/${USER_ID}/event-activity`]: status(httpStatus, { errorCode: code, message: 'x' }) });
    const { server } = setupCoverage(impl);
    const error = errorOf(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'event_activity' }));
    expect(error.code).toBe(code);
    expect(error.message).toMatch(pattern);
  });

  it('attendance reads nev-data-api /fan-attendance/{id}', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/fan-attendance/${USER_ID}`]: dataEnvelope({ userId: USER_ID, eventsWithTicket: 4, eventsCheckedIn: 3 }),
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'attendance' }))['data'];
    expect(calls[0]!.url.origin).toBe(DATA);
    expect(data).toEqual({ userId: USER_ID, eventsWithTicket: 4, eventsCheckedIn: 3 });
  });

  it('interactions POST userId and sinceDays, summarise by type and cap the rows', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ eventType: i % 3 === 0 ? 'Click' : 'Open', date: `d${i}` }));
    const { impl, calls } = routedFetch({ [`POST ${DATA}/analytics/user-interactions`]: dataEnvelope(rows) });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'interactions', since_days: 30 }))['data'] as Json;
    expect(calls[0]!.body).toEqual({ userId: USER_ID, sinceDays: 30 });
    expect(data.total).toBe(150);
    expect(data.by_type).toEqual({ Click: 50, Open: 100 });
    expect(data.interactions).toHaveLength(100);
    expect(data.truncated).toBe(true);
  });

  it('interactions default to 90 days', async () => {
    const { impl, calls } = routedFetch({ [`POST ${DATA}/analytics/user-interactions`]: dataEnvelope([]) });
    const { server } = setupCoverage(impl);
    await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'interactions' });
    expect((calls[0]!.body as Json).sinceDays).toBe(90);
  });

  it('rejects params that do not belong to the view', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_get_contact', { user_id: USER_ID, since_days: 5 })).param).toBe('since_days');
    expect(errorOf(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'purchases', kind: 'EVENT' })).param).toBe('kind');
    expect(impl).not.toHaveBeenCalled();
  });

  it('maps a missing contact to not_found', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_get_contact', { user_id: USER_ID })).type).toBe('not_found');
  });
});

describe('nevent_fan_stats', () => {
  it('overview reads /users/fan-stats', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/users/fan-stats`]: { totalFans: 1000, newFans30d: { current: 10, previous: 5 } } });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_fan_stats', {})) as Json;
    expect(calls[0]!.url.pathname).toBe('/users/fan-stats');
    expect(out.data.totalFans).toBe(1000);
  });

  it('top_fans ranks through /users/full in metric mode', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/users/full`]: {
        content: [{ id: 'u1', name: 'Ana', email: 'a@x.com', experiences: 7, totalSpent: { cents: 90000, state: 'KNOWN' }, fiscalId: 'X' }],
        number: 0,
        totalElements: 50,
        totalPages: 5,
        metricsAsOf: '2026-12-02',
      },
    });
    const { server } = setupCoverage(impl);
    const out = parse(
      await server.invoke('nevent_fan_stats', { view: 'top_fans', rank_by: 'experiences', order: 'desc', min_spent_cents: 1000, page_size: 5 })
    ) as Json;
    const q = calls[0]!.url.searchParams;
    expect(q.get('sort')).toBe('experiences');
    expect(q.get('order')).toBe('-1');
    expect(q.get('minSpentCents')).toBe('1000');
    expect(q.get('size')).toBe('5');
    expect(q.has('search')).toBe(false);
    expect(out.data.fans[0]).toEqual({ id: 'u1', name: 'Ana', email: 'a@x.com', experiences: 7, totalSpent: { cents: 90000, state: 'KNOWN' } });
    expect(out.data.metricsAsOf).toBe('2026-12-02');
  });

  it('top_fans defaults to total spend, descending, 10 rows', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/users/full`]: { content: [] } });
    const { server } = setupCoverage(impl);
    await server.invoke('nevent_fan_stats', { view: 'top_fans' });
    const q = calls[0]!.url.searchParams;
    expect([q.get('sort'), q.get('order'), q.get('size')]).toEqual(['totalSpent', '-1', '10']);
  });

  it('explains unpublished profiles and invalid combinations', async () => {
    const { impl } = routedFetch({ [`GET ${API}/users/full`]: status(503, { code: 'CONTACT_PROFILES_UNPUBLISHED', message: 'x' }) });
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_fan_stats', { view: 'top_fans' })).message).toMatch(/Do not retry/);
    expect(errorOf(await server.invoke('nevent_fan_stats', { rank_by: 'experiences' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_fan_stats', { view: 'top_fans', min_spent_cents: 9, max_spent_cents: 1 })).code).toBe('invalid_range');
  });
});
