/**
 * nevent_newsletter_stats, nevent_sending_setup, nevent_list_registrations, nevent_review_registrations.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, EVENT_ID, routedFetch, setupChannels, parse, errorOf, status } from './helpers/coverage-harness.js';
import { maskEmailAddress, nameInitials } from '../tools/channel-projections.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

describe('nevent_newsletter_stats (READ)', () => {
  const newsletter = {
    id: 'n1',
    name: 'Boletín Big Night',
    description: 'Novedades',
    active: true,
    totalSubscribers: 1200,
    confirmedSubscribers: 1000,
    pendingSubscribers: 150,
    unsubscribedCount: 50,
    totalViews: 9000,
    uniqueViews: 5000,
    totalSubmissions: 1300,
    successfulSubmissions: 1200,
    conversionRate: 24.0,
    lastViewedAt: '2026-12-02T10:00:00',
    labels: ['l1'],
    fieldOrder: ['email', 'name'],
    settings: { allowedDomains: ['x.es'], secret: 'nope' },
    customProperties: { internal: 'nope' },
    createdAt: '2026-01-01T00:00:00',
  };

  it('list: figures per newsletter, paginated, never subscribers or settings', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/newsletters`]: { content: [newsletter], totalElements: 1, totalPages: 1, number: 0 } });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_newsletter_stats', { search: 'big', page_size: 10 })) as Json;
    expect(calls[0]!.url.searchParams.get('search')).toBe('big');
    expect(calls[0]!.url.searchParams.get('size')).toBe('10');
    expect(out.newsletters[0]).toMatchObject({ id: 'n1', totalSubscribers: 1200, confirmedSubscribers: 1000, conversionRate: 24 });
    expect(JSON.stringify(out)).not.toMatch(/nope|allowedDomains|customProperties|fieldOrder/);
  });

  it('detail: one newsletter with labels and field count', async () => {
    const { impl } = routedFetch({ [`GET ${API}/newsletters/n1`]: newsletter });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_newsletter_stats', { view: 'detail', newsletter_id: 'n1' })) as Json;
    expect(out.newsletter).toMatchObject({ id: 'n1', labels: ['l1'], fieldCount: 2 });
  });

  it('daily_signups: counts per day with their total (one GET, no recompute)', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/newsletters/n1/analytics/daily`]: { data: [{ date: '2026-12-01', count: 5 }, { date: '2026-12-02', count: 7 }] } });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_newsletter_stats', { view: 'daily_signups', newsletter_id: 'n1', days: 14 })) as Json;
    expect(calls[0]!.url.searchParams.get('days')).toBe('14');
    expect(out).toMatchObject({ total_signups: 12, points_total: 2, days: 14 });
  });

  it('traffic: totals and one series by granularity', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/newsletters/n1/analytics/temporal`]: {
        totalViews: 100,
        uniqueViews: 60,
        totalSubmissions: 10,
        successfulSubmissions: 9,
        conversionRate: 15,
        dailyMetrics: [{ period: '2026-12-01', periodType: 'day', views: 10 }],
        weeklyMetrics: [{ period: '2026-W48', periodType: 'week', views: 70, uniqueViews: 40, submissions: 7, successfulSubmissions: 6, conversionRate: 17.5 }],
        monthlyMetrics: [],
      },
    });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_newsletter_stats', { view: 'traffic', newsletter_id: 'n1', granularity: 'week' })) as Json;
    expect(calls[0]!.url.searchParams.get('days')).toBe('30');
    expect(out.points).toEqual([{ period: '2026-W48', views: 70, uniqueViews: 40, submissions: 7, successfulSubmissions: 6, conversionRate: 17.5 }]);
    expect(out.totals.totalViews).toBe(100);
  });

  it('never calls the endpoints that recompute or answer sample data', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/newsletters/n1`]: newsletter,
      [`GET ${API}/newsletters/n1/analytics/daily`]: { data: [] },
      [`GET ${API}/newsletters/n1/analytics/temporal`]: {},
    });
    const { server } = setupChannels(impl);
    for (const view of ['detail', 'daily_signups', 'traffic']) await server.invoke('nevent_newsletter_stats', { view, newsletter_id: 'n1' });
    const paths = calls.map((c) => c.url.pathname);
    expect(paths.some((p) => /\/stats$|\/widget\/analytics$|\/metrics$|\/subscribers/.test(p))).toBe(false);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('the other views need newsletter_id; params of another view are refused', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_newsletter_stats', { view: 'traffic' })).code).toBe('newsletter_id_required');
    expect(errorOf(await server.invoke('nevent_newsletter_stats', { view: 'list', days: 5 })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_newsletter_stats', { view: 'detail', newsletter_id: 'n1', granularity: 'day' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });
});

describe('nevent_sending_setup (READ)', () => {
  const identity = {
    id: 'si1',
    sendingDomainId: 'sd1',
    purpose: 'MARKETING',
    origin: 'MANUAL',
    state: 'ACTIVE',
    defaultSender: true,
    active: { revision: 2, displayName: 'Big Night', fromEmail: 'hola@bignight.es', replyTo: 'info@bignight.es', activatedAt: '2026-11-01T00:00:00Z' },
    draft: { revision: 3, displayName: 'Big Night!', fromEmail: 'hola@bignight.es', warnings: ['REPLY_TO_MISSING'], needsTest: true },
    warnings: ['W1'],
    version: 5,
    etag: '"v5"',
  };
  const domain = {
    id: 'sd1',
    domain: 'bignight.es',
    ownerType: 'TENANT',
    owned: true,
    state: 'ACTIVE',
    etag: '"r1"',
    configRevision: 1,
    ses: { exists: true, verifiedForSending: true, verificationStatus: 'SUCCESS', observedAt: '2026-12-01T00:00:00Z' },
    dkim: { state: 'VERIFIED', sesStatus: 'SUCCESS', signingEnabled: true, tokens: ['abc', 'def'], previousTokens: ['old'] },
    mailFrom: { domain: 'mail.bignight.es', state: 'VERIFIED', mxFailurePolicy: 'PAUSE' },
    authBlockers: [],
    dns: {
      observedAt: '2026-12-01T00:00:00Z',
      wildcardDetected: false,
      records: [{ name: 'abc._domainkey.bignight.es', type: 'CNAME', expected: 'abc.dkim.amazonses.com', observed: ['x'], status: 'MATCH', nameservers: ['ns1'] }],
      root: { mx: ['mx'], spf: ['spf'] },
    },
    purposes: ['MARKETING'],
  };

  it('senders (default): identities with the default flagged, no etags or versions', async () => {
    const { impl } = routedFetch({ [`GET ${API}/sender-identities`]: [identity] });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_sending_setup', {})) as Json;
    expect(out.senders[0]).toMatchObject({ id: 'si1', state: 'ACTIVE', defaultSender: true });
    expect(out.senders[0].active.fromEmail).toBe('hola@bignight.es');
    expect(out.senders[0].draft.warnings).toEqual(['REPLY_TO_MISSING']);
    expect(JSON.stringify(out)).not.toMatch(/etag|"version"/);
  });

  it('domains: verification state and blockers, without DKIM tokens or DNS records', async () => {
    const { impl } = routedFetch({ [`GET ${API}/sending-domains`]: [domain] });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_sending_setup', { view: 'domains' })) as Json;
    expect(out.domains[0]).toMatchObject({ id: 'sd1', domain: 'bignight.es', ses: { verifiedForSending: true }, dkim: { state: 'VERIFIED' } });
    expect(JSON.stringify(out)).not.toMatch(/abc|def|"old"|records|etag/);
  });

  it('domain: adds the DNS records with what each should say (not what was observed)', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/sending-domains/sd1`]: domain });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_sending_setup', { view: 'domain', domain_id: 'sd1' })) as Json;
    expect(calls[0]!.url.pathname).toBe('/sending-domains/sd1');
    expect(out.domain.dns.records).toEqual([{ name: 'abc._domainkey.bignight.es', type: 'CNAME', expected: 'abc.dkim.amazonses.com', status: 'MATCH' }]);
  });

  it('domain needs domain_id; campaign_options refuses it', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_sending_setup', { view: 'domain' })).code).toBe('domain_id_required');
    expect(errorOf(await server.invoke('nevent_sending_setup', { view: 'campaign_options', domain_id: 'sd1' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  it('campaign_options: what each sender needs, with the operator-only blockers dropped', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/sender-identities/campaign-options`]: {
        enabled: true,
        resolution: 'PER_CAMPAIGN',
        defaultIdentityId: 'si1',
        senders: [
          {
            identityId: 'si1',
            state: 'ACTIVE',
            default: true,
            selectable: false,
            displayName: 'Big Night',
            fromEmail: 'hola@bignight.es',
            domain: 'bignight.es',
            evaluation: {
              purpose: 'MARKETING',
              gates: 'PREVIEW',
              blockers: [
                { type: 'DNS_POLICY', code: 'DMARC_MISSING', owner: 'YOUR_DNS', detail: 'Publish a DMARC record', audience: 'CUSTOMER' },
                { type: 'INFRA', code: 'SES_QUOTA', owner: 'NEVENT_TEAM', detail: 'internal quota detail', audience: 'OPERATOR' },
              ],
              warnings: [],
            },
          },
        ],
      },
    });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_sending_setup', { view: 'campaign_options' })) as Json;
    expect(out.senders[0].evaluation.blockers).toEqual([{ type: 'DNS_POLICY', code: 'DMARC_MISSING', owner: 'YOUR_DNS', detail: 'Publish a DMARC record' }]);
    expect(JSON.stringify(out)).not.toContain('SES_QUOTA');
  });

  it('only GETs: nothing is created, verified or activated', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/sender-identities`]: [], [`GET ${API}/sending-domains`]: [] });
    const { server } = setupChannels(impl);
    await server.invoke('nevent_sending_setup', {});
    await server.invoke('nevent_sending_setup', { view: 'domains' });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('nevent_list_registrations (READ, personal data masked)', () => {
  const purchase = {
    id: 'a'.repeat(24),
    tenantId: 't',
    userId: 'u1',
    eventId: EVENT_ID,
    eventName: 'Big Night',
    state: 'PENDING_APPROVAL',
    purchasedAt: '2026-12-02T10:00:00',
    couponCode: 'SECRET',
    totalPrice: 0,
    delivery: { address: 'Calle Falsa 123' },
    tickets: [
      {
        ticketId: 'tk1',
        ticketTypeId: 'tt1',
        ownerId: 'o1',
        ownerName: 'Ana María',
        surname: 'García López',
        ownerEmail: 'ana.garcia@example.com',
        phone: '+34600111222',
        fiscalId: '12345678Z',
        zipCode: '28001',
        birth: '1990-05-17',
        additional: { dni: '12345678Z' },
      },
    ],
  };

  it('defaults to PENDING_APPROVAL, masks e-mail and name, and drops everything else personal', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/landing-registrations`]: [purchase] });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_list_registrations', { event_id: EVENT_ID })) as Json;
    expect(calls[0]!.url.searchParams.get('state')).toBe('PENDING_APPROVAL');
    expect(calls[0]!.url.searchParams.get('eventId')).toBe(EVENT_ID);
    expect(out.registrations[0]).toEqual({
      purchase_id: 'a'.repeat(24),
      eventId: EVENT_ID,
      eventName: 'Big Night',
      state: 'PENDING_APPROVAL',
      purchasedAt: '2026-12-02T10:00:00',
      ticket_count: 1,
      attendees: [{ ticketTypeId: 'tt1', name: 'A. M.', email: 'a***@example.com' }],
    });
    expect(JSON.stringify(out)).not.toMatch(/ana\.garcia|García|600111222|12345678Z|1990|Calle Falsa|SECRET|28001|u1/);
  });

  it('caps the unpaginated list and says so', async () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ ...purchase, id: i.toString(16).padStart(24, '0') }));
    const { impl } = routedFetch({ [`GET ${API}/admin/landing-registrations`]: rows });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_list_registrations', { limit: 10, state: 'SUCCEEDED' })) as Json;
    expect(out.registrations).toHaveLength(10);
    expect(out).toMatchObject({ total: 80, truncated: true, state: 'SUCCEEDED' });
  });

  it('masking helpers', () => {
    expect(maskEmailAddress('ana@example.com')).toBe('a***@example.com');
    expect(maskEmailAddress('nope')).toBe('[email]');
    expect(nameInitials('  ana   maría ')).toBe('A. M.');
    expect(nameInitials('')).toBeUndefined();
    expect(nameInitials(42)).toBeUndefined();
  });
});

describe('nevent_review_registrations (WRITE)', () => {
  const ids = ['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)];
  const route = (id: string, action: string) => `POST ${API}/admin/landing-registrations/${id}/${action}`;
  const PENDING = `GET ${API}/admin/landing-registrations`;
  /** A pending purchase as nev-api lists it (with data that must never be shown unmasked). */
  const pendingRow = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    eventId: EVENT_ID,
    eventName: 'Big Night',
    state: 'PENDING_APPROVAL',
    tickets: [{ ticketTypeId: 'tt1', ownerName: 'Ana María', surname: 'García', ownerEmail: 'ana.garcia@example.com', phone: '+34600111222' }, { ticketTypeId: 'tt1', ownerName: 'Luis Pérez', ownerEmail: 'luis@example.com' }],
    ...extra,
  });
  const allPending = { [PENDING]: ids.map((id) => pendingRow(id)) };

  it('a single approval needs no confirmation and POSTs /approve; only the ticket count comes back', async () => {
    const { impl, calls } = routedFetch({ ...allPending, [route(ids[0]!, 'approve')]: [{ id: 'tk1', ownedByEmail: 'ana@example.com' }, { id: 'tk2' }] });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: [ids[0]] })) as Json;
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(out).toMatchObject({ action: 'approve', decided: 1, failed: 0 });
    expect(out.results).toEqual([{ purchase_id: ids[0], status: 'approved', tickets_created: 2 }]);
    expect(JSON.stringify(out)).not.toContain('ana@example.com');
    expect(out.note).toContain('does not e-mail');
  });

  it('a reject always needs confirmed=true and changes nothing without it', async () => {
    const { impl, calls } = routedFetch({ ...allPending, [route(ids[0]!, 'reject')]: '' });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_review_registrations', { action: 'reject', purchase_ids: [ids[0]] }));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('REJECTED');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const out = parse(await server.invoke('nevent_review_registrations', { action: 'reject', purchase_ids: [ids[0]], confirmed: true })) as Json;
    expect(out.results).toEqual([{ purchase_id: ids[0], status: 'rejected' }]);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('more than one approval at a time needs confirmed=true; duplicate ids count once', async () => {
    const { impl, calls } = routedFetch({ ...allPending, [route(ids[0]!, 'approve')]: [], [route(ids[1]!, 'approve')]: [] });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: [ids[0], ids[1]] })).code).toBe('confirmation_required');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const dup = parse(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: [ids[0], ids[0]] })) as Json;
    expect(dup.requested).toBe(1);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('each one gets its own result: a failure does not undo the others', async () => {
    const { impl } = routedFetch({
      ...allPending,
      [route(ids[0]!, 'approve')]: [{ id: 't' }],
      [route(ids[1]!, 'approve')]: status(400, { message: 'Purchase is not pending approval. Current state: SUCCEEDED' }),
      [route(ids[2]!, 'approve')]: [{ id: 't' }],
    });
    const { server } = setupChannels(impl);
    const out = parse(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: ids, confirmed: true })) as Json;
    expect(out).toMatchObject({ requested: 3, decided: 2, failed: 1 });
    expect(out.results.map((r: Json) => r.status)).toEqual(['approved', 'failed', 'approved']);
    expect(out.results[1].error).toContain('not pending approval');
  });

  it('a permission or network error stops the rest instead of repeating it', async () => {
    const { impl, calls } = routedFetch({ ...allPending, [route(ids[0]!, 'approve')]: status(403, { message: 'Forbidden' }) });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: ids, confirmed: true }));
    expect(error.code).toBe('forbidden');
    expect(error.message).toContain(`${ids[1]}=not_attempted`);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('the confirmation shows, per id, the event, the ticket count and the masked attendees (never the real data)', async () => {
    const { impl, calls } = routedFetch(allPending);
    const { server } = setupChannels(impl);
    const reject = errorOf(await server.invoke('nevent_review_registrations', { action: 'reject', purchase_ids: [ids[0], ids[1]] }));
    expect(reject.code).toBe('confirmation_required');
    for (const id of [ids[0], ids[1]]) expect(reject.message).toContain(String(id));
    expect(reject.message).toContain('event \\"Big Night\\"');
    expect(reject.message).toContain('2 ticket(s)');
    expect(reject.message).toContain('A. M. a***@example.com');
    expect(reject.message).toContain('L. P. l***@example.com');
    expect(reject.message).not.toMatch(/ana\.garcia|luis@|García|600111222/);
    const approve = errorOf(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: ids }));
    expect(approve.message).toContain('APPROVED at once');
    expect(approve.message).toContain(ids[2]!);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('refuses the WHOLE call, before any write, when an id is not pending (decided meanwhile or not found)', async () => {
    const { impl, calls } = routedFetch({ [PENDING]: [pendingRow(ids[0]!)] });
    const { server } = setupChannels(impl);
    for (const args of [
      { action: 'approve', purchase_ids: [ids[0], ids[1]], confirmed: true },
      { action: 'reject', purchase_ids: [ids[1]], confirmed: true },
      { action: 'approve', purchase_ids: [ids[1]] },
    ] as const) {
      const error = errorOf(await server.invoke('nevent_review_registrations', { ...args }));
      expect(error.code).toBe('registration_not_pending');
      expect(error.message).toContain(ids[1]!);
      expect(error.message).toContain('NOTHING WAS CHANGED');
    }
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(calls.every((c) => c.url.searchParams.get('state') === 'PENDING_APPROVAL')).toBe(true);
  });

  it('a failure of the pending list stops everything (no write)', async () => {
    const { impl, calls } = routedFetch({ [PENDING]: status(403, { message: 'Forbidden' }) });
    const { server } = setupChannels(impl);
    expect(errorOf(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: [ids[0]] })).code).toBe('forbidden');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('error text that quotes a person is masked', async () => {
    const { impl } = routedFetch({ ...allPending, [route(ids[0]!, 'approve')]: status(400, { message: 'Ticket type not found for ana@example.com +34 600 111 222' }) });
    const { server } = setupChannels(impl);
    const error = errorOf(await server.invoke('nevent_review_registrations', { action: 'approve', purchase_ids: [ids[0]] }));
    expect(error.message).not.toMatch(/ana@example\.com|600 111 222/);
  });
});
