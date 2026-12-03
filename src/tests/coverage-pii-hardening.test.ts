/**
 * PII hardening of the coverage tools:
 *  - the audit log redacts free-text searches and masks e-mails / phones (logging.ts);
 *  - the views that used to pass backend documents through now return allow-lists, so unknown
 *    fields are dropped (read-projections.ts);
 *  - the nev-api reads refresh an expired token like the other session clients (read-api.ts).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { redactSensitiveFields, maskPiiInString } from '../tools/logging.js';
import { DataClient } from '../clients/data-client.js';
import { PaidMediaClient } from '../clients/paid-media-client.js';
import { SessionClients } from '../clients/session-clients.js';
import { ReadApi } from '../clients/read-api.js';
import { CUSTOM_FIELD_SAMPLE_CAP, CUSTOM_FIELD_SAMPLE_CLIP } from '../tools/read-projections.js';
import {
  API,
  DATA,
  EVENT_ID,
  USER_ID,
  routedFetch,
  setupCoverage,
  jsonResponse,
  parse,
  dataEnvelope,
} from './helpers/coverage-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// W1 - audit log
// ---------------------------------------------------------------------------

describe('audit log: free-text searches and contact data', () => {
  it.each([
    ['nevent_search_contacts', 'query'],
    ['nevent_get_contact', 'activity_query'],
    ['nevent_list_sales', 'search'],
    ['nevent_list_labels', 'search'],
  ])('redacts %s.%s but keeps the ids', (tool, key) => {
    const out = redactSensitiveFields({ [key]: 'Maria Lopez', user_id: USER_ID, event_id: EVENT_ID, page: 2 }, tool);
    expect(out[key]).toBe('[REDACTED]');
    expect(out['user_id']).toBe(USER_ID);
    expect(out['event_id']).toBe(EVENT_ID);
    expect(out['page']).toBe(2);
  });

  it('keeps a search param of a tool that is not listed (campaign names are not personal data)', () => {
    expect(redactSensitiveFields({ search: 'summer' }, 'nevent_list_campaigns')['search']).toBe('summer');
    expect(redactSensitiveFields({ query: 'VIP' })['query']).toBe('VIP');
  });

  it('masks e-mails and phones inside any string, at any tool and nested depth', () => {
    const out = redactSensitiveFields({
      note: 'write to ana.garcia@example.com',
      filters: [{ value: '+34 612 345 678' }, { value: 'plain' }],
      definition: { stanzas: [{ criteria: [{ value: 'bob@x.io' }] }] },
    });
    expect(out['note']).toBe('write to [email]');
    expect((out['filters'] as Json[])[0]!['value']).toBe('[phone]');
    expect((out['filters'] as Json[])[1]!['value']).toBe('plain');
    expect(JSON.stringify(out)).not.toContain('bob@x.io');
  });

  it('does not mangle ids, dates, uuids or short numbers', () => {
    for (const value of [
      USER_ID,
      EVENT_ID,
      '2026-12-03',
      '2026-12-03T10:00:00Z',
      '123e4567-e89b-12d3-a456-426614174000',
      '12345',
      'segment-7',
    ]) {
      expect(maskPiiInString(value)).toBe(value);
    }
    expect(maskPiiInString('call 612345678 now')).toBe('call [phone] now');
  });

  it('does not mutate its input', () => {
    const input = { query: 'a@b.com', nested: { v: 'a@b.com' } };
    redactSensitiveFields(input, 'nevent_search_contacts');
    expect(input.query).toBe('a@b.com');
    expect(input.nested.v).toBe('a@b.com');
  });
});

// ---------------------------------------------------------------------------
// W4 + W2 - contacts, sales
// ---------------------------------------------------------------------------

describe('contact views are allow-lists', () => {
  it('interactions drop the recipient address and any unknown field', async () => {
    const rows = [
      { date: '2026-11-01', channel: 'EMAIL', campaignId: 'c1', campaignName: 'Black Friday', eventType: 'OPEN', messageId: 'm1', recipientEmail: 'ana@x.com', ip: '1.2.3.4' },
    ];
    const { impl } = routedFetch({ [`POST ${DATA}/analytics/user-interactions`]: dataEnvelope(rows) });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'interactions' })) as Json;
    expect(out.data.interactions[0]).toEqual({
      date: '2026-11-01',
      channel: 'EMAIL',
      campaignId: 'c1',
      campaignName: 'Black Friday',
      eventType: 'OPEN',
      messageId: 'm1',
    });
    expect(out.data.by_type).toEqual({ OPEN: 1 });
    expect(JSON.stringify(out)).not.toContain('ana@x.com');
    expect(JSON.stringify(out)).not.toContain('1.2.3.4');
  });

  it('fan attendance keeps the known counters only', async () => {
    const { impl } = routedFetch({
      [`GET ${DATA}/fan-attendance/${USER_ID}`]: dataEnvelope({
        userId: USER_ID,
        eventsWithTicket: 4,
        eventsCheckedIn: 3,
        eventsNoShow: 1,
        eventsUnknown: 0,
        eventsUpcoming: 0,
        builtAt: '2026-12-01T00:00:00Z',
        internalDebug: 'x',
      }),
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'attendance' })) as Json;
    expect(out.data).toEqual({
      userId: USER_ID,
      eventsWithTicket: 4,
      eventsCheckedIn: 3,
      eventsNoShow: 1,
      eventsUnknown: 0,
      eventsUpcoming: 0,
      builtAt: '2026-12-01T00:00:00Z',
    });
  });

  it('event_activity overview and row detail drop unknown fields', async () => {
    const row = {
      rowKey: 'r1',
      kind: 'EVENT',
      title: 'Festival',
      date: { start: '2026-07-01', end: '2026-07-03', precision: 'DATE', timezone: 'Europe/Madrid', hidden: 'x' },
      metrics: { purchasedTickets: { knownValue: '2', unknownCount: 0, status: 'KNOWN', secret: 'x' }, ticketValue: { knownValue: '5000', currency: 'EUR', basis: 'TICKET_REPORTED', valueBases: ['BREAKDOWN_BASE'] } },
      capabilities: { cashless: 'AVAILABLE', marketing: 'UNKNOWN', manageEdition: false },
      coverage: { status: 'KNOWN_SOURCES', reasons: ['R1'] },
      channelLabels: ['Web'],
      internalNote: 'do not leak',
    };
    const { impl } = routedFetch({
      [`GET ${API}/users/${USER_ID}/event-activity`]: {
        contractVersion: 'fan-event-activity-v1',
        snapshotToken: 'tok',
        generatedAt: '2026-12-03T00:00:00Z',
        userId: USER_ID,
        freshness: { status: 'CURRENT', relationsAsOf: '2026-12-03T00:00:00Z', staffEmail: 'x@y.com' },
        history: { rowCount: 1, metrics: {}, coverage: { status: 'KNOWN_SOURCES', reasons: [] } },
        page: { content: [row], number: 0, size: 25, totalElements: 1, totalPages: 1, hasNext: false },
        debug: { sql: 'select 1' },
      },
      [`GET ${API}/users/${USER_ID}/event-activity/rows/r1`]: {
        contractVersion: 'fan-event-activity-v1',
        snapshotToken: 'tok',
        row,
        members: { content: [{ memberKey: 'm1', title: 'Pass', role: 'ADMISSION', status: 'CONFIRMED', restricted: false, evidence: { raw: 'x' } }], number: 0 },
        extra: 'x',
      },
    });
    const { server } = setupCoverage(impl);
    const overview = parse(await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'event_activity' })) as Json;
    const text = JSON.stringify(overview);
    expect(overview.data.page.items[0].rowKey).toBe('r1');
    expect(overview.data.page.items[0].metrics.purchasedTickets).toEqual({ knownValue: '2', unknownCount: 0, status: 'KNOWN' });
    expect(overview.data.page.totalElements).toBe(1);
    for (const leak of ['do not leak', 'select 1', 'x@y.com', 'hidden', 'secret']) expect(text).not.toContain(leak);

    const detail = parse(
      await server.invoke('nevent_get_contact', { user_id: USER_ID, view: 'event_activity', row_key: 'r1', snapshot_token: 'tok' })
    ) as Json;
    expect(detail.data.row.rowKey).toBe('r1');
    expect(detail.data.members.items[0]).toEqual({ memberKey: 'm1', title: 'Pass', role: 'ADMISSION', status: 'CONFIRMED', restricted: false });
    expect(JSON.stringify(detail)).not.toContain('do not leak');
    expect(JSON.stringify(detail)).not.toContain('"extra"');
  });

  it('fan stats overview and the ranking metadata are allow-listed', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/users/fan-stats`]: {
        totalFans: 10,
        newFans30d: { current: 3, previous: 1, changePercent: 200, cohort: ['a@x.com'] },
        monthlyNewFans: [{ month: '2026-11', count: 2, ids: ['u1'] }],
        timeZone: 'Europe/Madrid',
        topSpenderEmail: 'a@x.com',
      },
      [`GET ${API}/users/full`]: {
        content: [],
        metricsAsOf: { totalSpent: 't1', experiences: 't2', computedAt: 't3', host: 'internal' },
        metadata: { valuation: { currency: 'EUR', scale: 2, converted: false, token: 'x' }, other: 'y' },
      },
    });
    const { server } = setupCoverage(impl);
    const overview = parse(await server.invoke('nevent_fan_stats', {})) as Json;
    expect(overview.data).toEqual({
      totalFans: 10,
      timeZone: 'Europe/Madrid',
      newFans30d: { current: 3, previous: 1, changePercent: 200 },
      monthlyNewFans: [{ month: '2026-11', count: 2 }],
    });
    const ranking = parse(await server.invoke('nevent_fan_stats', { view: 'top_fans' })) as Json;
    expect(ranking.data.metricsAsOf).toEqual({ totalSpent: 't1', experiences: 't2', computedAt: 't3' });
    expect(ranking.data.metadata).toEqual({ valuation: { currency: 'EUR', scale: 2, converted: false } });
  });
});

describe('sales: ticket codes are not returned', () => {
  it('drops the ticket code from the sale detail', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/purchases/admin/p1`]: { id: 'p1', tickets: [{ id: 't1', code: 'QR-SECRET-123', price: 25, status: 'VALID' }] },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_sales', { purchase_id: 'p1' })) as Json;
    expect(out.purchase.tickets.items[0]).toEqual({ id: 't1', price: 25, status: 'VALID' });
    expect(JSON.stringify(out)).not.toContain('QR-SECRET-123');
  });
});

// ---------------------------------------------------------------------------
// W2 - event views
// ---------------------------------------------------------------------------

describe('event views are allow-lists', () => {
  const invoke = async (route: Record<string, unknown>, params: Record<string, unknown>) => {
    const { impl } = routedFetch(route);
    const { server } = setupCoverage(impl);
    return parse(await server.invoke('nevent_get_event', { event_id: EVENT_ID, ...params })) as Json;
  };

  it('attendance and abandoned carts drop unknown fields', async () => {
    const attendance = await invoke(
      { [`GET ${DATA}/events/${EVENT_ID}/attendance`]: dataEnvelope({ eventId: EVENT_ID, coverage: 'FULL', soldTickets: 10, checkedInTickets: 8, holderEmails: ['a@x.com'] }) },
      { view: 'attendance' }
    );
    expect(attendance.data).toEqual({ eventId: EVENT_ID, coverage: 'FULL', soldTickets: 10, checkedInTickets: 8 });

    const carts = await invoke(
      {
        [`GET ${DATA}/events/${EVENT_ID}/carts`]: dataEnvelope({
          eventId: EVENT_ID,
          carts: 5,
          abandoned: 3,
          byMethod: { COUPON: 1, CLICK: 0, WINDOW: 0, ORGANIC: 1, UNKNOWN: 0, leaked: 9 },
          buyers: ['a@x.com'],
        }),
      },
      { view: 'abandoned_carts' }
    );
    expect(carts.data).toEqual({ eventId: EVENT_ID, carts: 5, abandoned: 3, byMethod: { COUPON: 1, CLICK: 0, WINDOW: 0, ORGANIC: 1, UNKNOWN: 0 } });
  });

  it('ratings: stats are allow-listed and the free text is clipped', async () => {
    const out = await invoke(
      {
        [`GET ${API}/events/admin/events/${EVENT_ID}/ratings/stats`]: {
          eventId: EVENT_ID,
          totalRatings: 3,
          averageRating: 4,
          distribution: { '4': 2, '5': 1 },
          raterEmails: ['a@x.com'],
        },
        [`GET ${API}/events/admin/events/${EVENT_ID}/ratings`]: { content: [{ rating: 5, ratingDetail: 'x'.repeat(2000), userEmail: 'a@x.com' }] },
      },
      { view: 'ratings' }
    );
    expect(out.data.stats).toEqual({ eventId: EVENT_ID, totalRatings: 3, averageRating: 4, distribution: { '4': 2, '5': 1 } });
    expect(out.data.ratings.items[0].ratingDetail.length).toBeLessThanOrEqual(301);
    expect(JSON.stringify(out)).not.toContain('a@x.com');
  });

  it('lineup drops publisher, notes beyond the clip and unknown performer fields; sessions are capped', async () => {
    const sessions = Array.from({ length: 150 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, publishedBy: 'boss@x.com', performers: [] }));
    sessions[0] = {
      id: 's0',
      name: 'Main',
      publishedBy: 'boss@x.com',
      performers: [{ sessionPerformerId: 'sp1', notes: 'n'.repeat(1000), performer: { id: 'p1', name: 'DJ', description: 'bio', socialLinks: { x: 'y' }, genres: ['house'] } }] as never,
    };
    const out = await invoke(
      {
        [`GET ${API}/admin/events/${EVENT_ID}/lineup`]: { eventId: EVENT_ID, eventName: 'Fest', sessions },
        [`GET ${API}/events/${EVENT_ID}/music-profile`]: {
          performers: [{ performerId: 'p1', source: 'MANUAL', extra: 'x' }],
          genres: [{ macro: 'house', source: 'AUTO' }],
          genreTags: ['deep'],
          internal: 1,
        },
      },
      { view: 'lineup' }
    );
    expect(out.data.lineup.sessions).toHaveLength(100);
    const first = out.data.lineup.sessions[0];
    expect(first.performers[0].performer).toEqual({ id: 'p1', name: 'DJ', style: undefined, genres: ['house'] });
    expect(first.performers[0].notes.length).toBeLessThanOrEqual(201);
    const text = JSON.stringify(out);
    for (const leak of ['boss@x.com', 'bio', 'socialLinks', '"extra"', '"internal"']) expect(text).not.toContain(leak);
    expect(out.data.music_profile.performers).toEqual([{ performerId: 'p1', source: 'MANUAL' }]);
  });

  it('web_traffic keeps the known blocks and drops the GA4 property id and unknown fields', async () => {
    const out = await invoke(
      {
        [`GET ${API}/api/web-analytics/ga4/events/${EVENT_ID}/traffic`]: {
          eventId: EVENT_ID,
          status: 'OK',
          propertyId: '123456789',
          propertyTimeZone: 'Europe/Madrid',
          pageSessions: { status: 'OK', sessions: 100, screenPageViews: 300, quality: { sampled: false, rowCount: 3 }, missing: [] },
          codeSessions: { status: 'OK', eventOnly: 5, byCampaign: [{ provider: 'META', campaignId: 'c1', sessions: 7, secret: 'x' }] },
          channels: { status: 'OK', dimension: 'channel', items: [{ value: 'organic', label: 'Organic', sessions: 50, userIds: ['u1'] }] },
          quota: { tokensPerDayRemaining: 100, tokensPerHourRemaining: 10, serviceAccount: 'sa@gcp' },
          oauthToken: 'ya29.secret',
        },
      },
      { view: 'web_traffic' }
    );
    const text = JSON.stringify(out);
    expect(out.data.pageSessions).toMatchObject({ status: 'OK', sessions: 100, screenPageViews: 300 });
    expect(out.data.codeSessions.byCampaign).toEqual([{ provider: 'META', campaignId: 'c1', sessions: 7 }]);
    expect(out.data.channels.items).toEqual([{ value: 'organic', label: 'Organic', sessions: 50 }]);
    for (const leak of ['123456789', 'ya29.secret', 'sa@gcp', 'userIds', '"secret"']) expect(text).not.toContain(leak);
  });

  it('campaign_performance drops who decided the link, the evidence and unknown fields', async () => {
    const out = await invoke(
      {
        [`GET ${API}/api/campaign-event-links/events/${EVENT_ID}/performance`]: {
          eventId: EVENT_ID,
          totalsComplete: true,
          campaigns: [
            {
              link: { linkId: 'l1', status: 'CONFIRMED', provider: 'META', campaignName: 'Promo', decidedBy: 'boss@x.com', evidence: { raw: 'x' }, accountId: 'act_1' },
              status: 'OK',
              paid: { spendByCurrency: [{ currency: 'EUR', amount: '10.00' }], impressions: 100, clicks: 5, accessToken: 'tok' },
              owned: { email: { sent: 10, delivered: 9, recipients: ['a@x.com'] } },
            },
          ],
          exclusivePaidTotals: { impressions: 100, clicks: 5, campaignCount: 1, spendByCurrency: [{ currency: 'EUR', amount: '10.00' }], providers: ['META'] },
          debug: 'x',
        },
      },
      { view: 'campaign_performance' }
    );
    const campaign = out.data.campaigns[0];
    expect(campaign.link).toEqual({ linkId: 'l1', status: 'CONFIRMED', provider: 'META', campaignName: 'Promo' });
    expect(campaign.paid).toEqual({ impressions: 100, clicks: 5, spendByCurrency: [{ currency: 'EUR', amount: '10.00' }] });
    expect(campaign.owned.email).toEqual({ sent: 10, delivered: 9 });
    expect(out.data.exclusivePaidTotals.providers).toEqual(['META']);
    const text = JSON.stringify(out);
    for (const leak of ['boss@x.com', 'act_1', 'tok', 'a@x.com', '"debug"']) expect(text).not.toContain(leak);
  });
});

// ---------------------------------------------------------------------------
// W2 - audience custom field samples
// ---------------------------------------------------------------------------

describe('custom field sample values', () => {
  it('caps the count, clips each value, allow-lists the field and tells the model they are shown', async () => {
    const samples = Array.from({ length: 50 }, (_, i) => (i === 0 ? 'y'.repeat(500) : `v${i}`));
    const { impl } = routedFetch({
      [`GET ${DATA}/custom-fields/properties/shirt`]: {
        success: true,
        field: { property_name: 'shirt', data_type: 'TEXT', display_name: 'Shirt', total_records: 1000, sample_values: samples, connection_string: 'x' },
      },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_custom_fields', { view: 'values', property_name: 'shirt' })) as Json;
    expect(out.field.sample_values).toHaveLength(CUSTOM_FIELD_SAMPLE_CAP);
    expect(out.field.sample_values[0].length).toBeLessThanOrEqual(CUSTOM_FIELD_SAMPLE_CLIP + 1);
    expect(out.field.sample_values_total).toBe(50);
    expect(out.field.sample_values_truncated).toBe(true);
    expect(JSON.stringify(out)).not.toContain('connection_string');
    expect(server.descriptions['nevent_list_custom_fields']).toMatch(/personal data/);
    expect(server.descriptions['nevent_list_custom_fields']).toMatch(new RegExp(`${CUSTOM_FIELD_SAMPLE_CAP} values`));
  });
});

// ---------------------------------------------------------------------------
// W3 - nev-api reads refresh an expired token
// ---------------------------------------------------------------------------

describe('ReadApi: expired access token', () => {
  function fakeJwt(payload: Record<string, unknown>): string {
    return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  }

  it('refreshes once on a 401 from nev-api and retries with the new token', async () => {
    const dataClient = new DataClient({ baseUrl: DATA, jwtToken: 'old-jwt' }, 'tenant_home');
    const paid = new PaidMediaClient({ baseUrl: API, jwtToken: 'old-jwt' });
    const newAccess = fakeJwt({ tenantId: 'tenant_home' });
    // SessionClients wires the refresh callback into dataClient (after the tools were registered, in the app).
    const api = new ReadApi(dataClient, API);
    new SessionClients(dataClient, paid, API, 'tenant_home', 'rt-initial');

    const authHeaders: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) return jsonResponse({ access_token: newAccess, refresh_token: 'rt-v2' });
      authHeaders.push(String((init?.headers as Record<string, string>)['Authorization']));
      return authHeaders.length === 1 ? jsonResponse({ message: 'expired' }, 401) : jsonResponse({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await api.nevApi('/users/fan-stats')).toEqual({ ok: true });
    expect(authHeaders).toEqual(['Bearer old-jwt', `Bearer ${newAccess}`]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('still fails with the 401 when there is no refresh token', async () => {
    const dataClient = new DataClient({ baseUrl: DATA, jwtToken: 'old-jwt' }, 'tenant_home');
    const paid = new PaidMediaClient({ baseUrl: API, jwtToken: 'old-jwt' });
    new SessionClients(dataClient, paid, API, 'tenant_home');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ message: 'expired' }, 401)));
    await expect(new ReadApi(dataClient, API).nevApi('/users/fan-stats')).rejects.toMatchObject({ neventError: { type: 'authentication_error' } });
  });
});
