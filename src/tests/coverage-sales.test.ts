/**
 * nevent_list_sales, nevent_list_editions and the `purchases` view of nevent_event_sales_provenance.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { getToolOperationType } from '../config/operation-mode.js';
import { API, DATA, EVENT_ID, routedFetch, setupCoverage, parse, errorOf, status, dataEnvelope } from './helpers/coverage-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

describe('nevent_list_sales', () => {
  it('is READ and read-only annotated', () => {
    const { server } = setupCoverage(routedFetch({}).impl);
    expect(getToolOperationType('nevent_list_sales')).toBe('READ');
    expect(getToolOperationType('nevent_list_editions')).toBe('READ');
    expect(server.annotations['nevent_list_sales']).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(server.descriptions['nevent_list_sales']).toMatch(/Also known as/);
  });

  it('maps filters to the /purchases/admin query and projects rows', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/purchases/admin`]: {
        content: [{ id: 'p1', userEmail: 'a@x.com', userName: 'Ana', status: 'PAID', totalPrice: 5000, currency: 'EUR', provider: { name: 'Shopify', type: 'x', logoUrl: 'u' }, internal: 'zzz' }],
        number: 0,
        totalElements: 120,
        totalPages: 5,
        totalMode: 'EXACT',
        cursors: { prev: null, next: 'abc' },
        offsetLimit: 1000,
      },
    });
    const { server } = setupCoverage(impl);
    const out = parse(
      await server.invoke('nevent_list_sales', {
        search: 'ana',
        states: ['SUCCEEDED', 'COMPLETE'],
        type: 'shop',
        event_id: EVENT_ID,
        from: '2026-01-01',
        to: '2026-01-31',
        min_amount_cents: 100,
        max_amount_cents: 9000,
        sort_by: 'totalPrice',
        sort_dir: 'asc',
        page_size: 10,
      })
    ) as Json;
    const q = calls[0]!.url.searchParams;
    expect(q.get('searchTerm')).toBe('ana');
    expect(q.get('states')).toBe('SUCCEEDED,COMPLETE');
    expect(q.get('type')).toBe('shop');
    expect(q.get('eventId')).toBe(EVENT_ID);
    expect(q.get('startDate')).toBe('2026-01-01T00:00:00Z');
    expect(q.get('endDate')).toBe('2026-01-31T23:59:59.999Z');
    expect(q.get('minAmount')).toBe('100');
    expect(q.get('maxAmount')).toBe('9000');
    expect(q.get('sortBy')).toBe('totalPrice');
    expect(q.get('sortDir')).toBe('asc');
    expect(q.get('size')).toBe('10');
    expect(q.get('page')).toBe('0');
    expect(out.sales[0]).toEqual({ id: 'p1', userEmail: 'a@x.com', userName: 'Ana', status: 'PAID', totalPrice: 5000, currency: 'EUR', provider: { name: 'Shopify', type: 'x' } });
    expect(out.cursors).toEqual({ prev: null, next: 'abc' });
    expect(out.totalMode).toBe('EXACT');
    expect(out.totalElements).toBe(120);
  });

  it('uses the cursor instead of page', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/purchases/admin`]: { content: [] } });
    const { server } = setupCoverage(impl);
    await server.invoke('nevent_list_sales', { cursor: 'abc', page: 3 });
    expect(calls[0]!.url.searchParams.get('cursor')).toBe('abc');
    expect(calls[0]!.url.searchParams.has('page')).toBe(false);
    expect(calls[0]!.url.searchParams.get('size')).toBe('25');
  });

  it('reads the admin detail of one sale without billing address or payment id', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/purchases/admin/p1`]: {
        id: 'p1',
        status: 'PAID',
        totalAmount: 50,
        currency: 'EUR',
        paymentId: 'pi_secret',
        billingAddress: { street: 'Calle 1' },
        notes: 'private',
        user: { id: 'u1', email: 'a@x.com', firstName: 'Ana', lastName: 'G', phone: '+34', extra: 1 },
        tickets: [{ id: 't1', code: 'C', price: 25, status: 'VALID', seatNumber: '1' }],
        statusHistory: [{ status: 'PAID', timestamp: 't', note: 'free text' }],
      },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_sales', { purchase_id: 'p1' })) as Json;
    expect(calls[0]!.url.pathname).toBe('/purchases/admin/p1');
    expect(out.purchase.buyer).toEqual({ id: 'u1', email: 'a@x.com', firstName: 'Ana', lastName: 'G', phone: '+34' });
    expect(out.purchase.tickets.items[0]).toEqual({ id: 't1', code: 'C', price: 25, status: 'VALID' });
    const text = JSON.stringify(out);
    for (const secret of ['pi_secret', 'Calle 1', 'private', 'free text']) expect(text).not.toContain(secret);
  });

  it('rejects purchase_id combined with filters, and inverted ranges', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_list_sales', { purchase_id: 'p1', search: 'x' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_list_sales', { from: '2026-02-01', to: '2026-01-01' })).code).toBe('invalid_range');
    expect(errorOf(await server.invoke('nevent_list_sales', { min_amount_cents: 10, max_amount_cents: 5 })).code).toBe('invalid_range');
    expect(impl).not.toHaveBeenCalled();
  });

  it('explains busy-index and cursor errors', async () => {
    const busy = routedFetch({ [`GET ${API}/purchases/admin`]: status(503, { code: 'SALES_BUSY', message: 'busy' }) });
    const { server } = setupCoverage(busy.impl);
    const error = errorOf(await server.invoke('nevent_list_sales', {}));
    expect(error.code).toBe('SALES_BUSY');
    expect(error.message).toMatch(/Retry once/);

    const cur = routedFetch({ [`GET ${API}/purchases/admin`]: status(400, { code: 'OFFSET_LIMIT_EXCEEDED', message: 'x' }) });
    const { server: s2 } = setupCoverage(cur.impl);
    expect(errorOf(await s2.invoke('nevent_list_sales', { page: 99999 })).message).toMatch(/cursors\.next/);
  });

  it('maps 403 to forbidden with permission guidance', async () => {
    const { impl } = routedFetch({ [`GET ${API}/purchases/admin`]: status(403, { message: 'denied' }) });
    const { server } = setupCoverage(impl);
    const error = errorOf(await server.invoke('nevent_list_sales', {}));
    expect(error.code).toBe('forbidden');
    expect(error.message).toMatch(/Nevent permissions/);
  });
});

describe('nevent_list_editions', () => {
  it('lists editions with q and paging', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/editions`]: { content: [{ id: 'e1', tenantId: 't', name: 'Fest 2026', revision: 3, extra: 1 }], number: 0, totalElements: 1, totalPages: 1 },
    });
    const { server } = setupCoverage(impl);
    const out = parse(await server.invoke('nevent_list_editions', { q: 'fest', page: 0, page_size: 10 })) as Json;
    expect(calls[0]!.url.searchParams.get('q')).toBe('fest');
    expect(calls[0]!.url.searchParams.get('size')).toBe('10');
    expect(out.editions).toEqual([{ id: 'e1', tenantId: 't', name: 'Fest 2026', revision: 3 }]);
  });

  it('reads the detail and the history of one edition', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/editions/e1`]: { id: 'e1', name: 'Fest', revision: 1, members: [{ id: 'm1', role: 'ADMISSION', status: 'CONFIRMED', eventId: EVENT_ID, evidence: { big: true } }], membersTruncated: false },
      [`GET ${API}/editions/e1/history`]: { content: [{ id: 'm1', status: 'REVOKED' }], number: 0, totalElements: 1, totalPages: 1 },
    });
    const { server } = setupCoverage(impl);
    const detail = parse(await server.invoke('nevent_list_editions', { edition_id: 'e1' })) as Json;
    expect(detail.members.items[0]).toEqual({ id: 'm1', role: 'ADMISSION', status: 'CONFIRMED', eventId: EVENT_ID });
    const hist = parse(await server.invoke('nevent_list_editions', { edition_id: 'e1', view: 'history' })) as Json;
    expect(hist.revisions).toEqual([{ id: 'm1', status: 'REVOKED' }]);
    expect(calls.map((c) => c.url.pathname)).toEqual(['/editions/e1', '/editions/e1/history']);
  });

  it('validates parameter combinations', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_list_editions', { view: 'history' })).code).toBe('edition_id_required');
    expect(errorOf(await server.invoke('nevent_list_editions', { edition_id: 'e1', q: 'x' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_list_editions', { edition_id: 'e1', page: 1 })).code).toBe('param_not_applicable');
  });
});

describe('nevent_event_sales_provenance view purchases', () => {
  const base = { event_id: EVENT_ID, view: 'purchases', from: '2026-01-01', to: '2026-01-31' };

  it('calls /sales-provenance/purchases with key, grouping, page and pageSize', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/events/${EVENT_ID}/sales-provenance/purchases`]: dataEnvelope({ totalRows: 1, rows: [{ purchaseId: 'p1' }] }),
    });
    const { server } = setupCoverage(impl);
    const out = parse(
      await server.invoke('nevent_event_sales_provenance', { ...base, key: 'KEY_1', dimension: 'provider', page: 2, page_size: 20, currency: 'EUR' })
    ) as Json;
    const q = calls[0]!.url.searchParams;
    expect(q.get('key')).toBe('KEY_1');
    expect(q.get('dimension')).toBe('provider');
    expect(q.get('page')).toBe('2');
    expect(q.get('pageSize')).toBe('20');
    expect(q.get('currency')).toBe('EUR');
    expect(out.data.rows).toHaveLength(1);
    expect(out.export_note).toMatch(/does not download files/);
  });

  it('never calls the CSV export endpoint', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/events/${EVENT_ID}/sales-provenance/purchases`]: dataEnvelope({ rows: [] }),
    });
    const { server } = setupCoverage(impl);
    await server.invoke('nevent_event_sales_provenance', { ...base, key: 'K' });
    expect(calls.some((c) => c.url.pathname.includes('export'))).toBe(false);
  });

  it('requires key and applies the marketing level/parent rules', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(errorOf(await server.invoke('nevent_event_sales_provenance', base)).code).toBe('key_required');
    expect(errorOf(await server.invoke('nevent_event_sales_provenance', { ...base, key: 'K', level: 'medium' })).code).toBe('parent_required');
    expect(impl).not.toHaveBeenCalled();
  });

  it('rejects purchases-only params on other views', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    const error = errorOf(await server.invoke('nevent_event_sales_provenance', { event_id: EVENT_ID, view: 'summary', from: '2026-01-01', to: '2026-01-31', key: 'K' }));
    expect(error.code).toBe('param_not_applicable');
    expect(error.param).toBe('key');
  });
});
