/**
 * nevent_event_lifecycle, nevent_update_event_assistant_content, nevent_create_coupons,
 * nevent_list_coupons, nevent_invite_attendees, nevent_ticket_support.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, EVENT_ID, routedFetch, setupOps, parse, errorOf, status } from './helpers/coverage-harness.js';
import { maskEmail } from '../tools/event-ops.js';
import { logger } from '../logger.js';
import { projectEventDetails } from '../tools/event-detail.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const eventDoc = (state: string, hidden = false) => ({ event: { id: EVENT_ID, state, hidden, description: { name: 'Big Night' } } });

describe('nevent_event_lifecycle', () => {
  it('publish: refuses anything but a DRAFT, before asking for consent', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('ACTIVE') });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'publish' }));
    expect(error.code).toBe('invalid_event_state');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('publish: without confirmed it changes nothing and names the event', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('DRAFT') });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'publish' }));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('Big Night');
    expect(error.message).toContain('LIVE');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('publish: confirmed POSTs /publish', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('DRAFT'), [`POST ${API}/events/${EVENT_ID}/publish`]: {} });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'publish', confirmed: true })) as Json;
    expect(out).toMatchObject({ done: true, action: 'publish', event_id: EVENT_ID });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
  });

  it('hide / unhide: PUT /hide?hidden=, skipping no-ops without consent', async () => {
    const hide = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('ACTIVE', false), [`PUT ${API}/events/${EVENT_ID}/hide`]: {} });
    const s1 = setupOps(hide.impl);
    await s1.server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'hide', confirmed: true });
    const put = hide.calls.find((c) => c.method === 'PUT')!;
    expect(put.url.searchParams.get('hidden')).toBe('true');
    expect(put.body).toBeUndefined();

    const noop = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('ACTIVE', true) });
    const s2 = setupOps(noop.impl);
    const out = parse(await s2.server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'hide' })) as Json;
    expect(out.unchanged).toBe(true);
    expect(noop.calls).toHaveLength(1);

    const unhide = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('ACTIVE', true), [`PUT ${API}/events/${EVENT_ID}/hide`]: {} });
    const s3 = setupOps(unhide.impl);
    await s3.server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'unhide', confirmed: true });
    expect(unhide.calls.find((c) => c.method === 'PUT')!.url.searchParams.get('hidden')).toBe('false');
  });

  it('set_state: PUT /state/PAUSED on a live event; a DRAFT is refused (it would skip ticket generation)', async () => {
    const live = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('ACTIVE'), [`PUT ${API}/events/${EVENT_ID}/state/PAUSED`]: {} });
    const s1 = setupOps(live.impl);
    const out = parse(await s1.server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'set_state', state: 'PAUSED', confirmed: true })) as Json;
    expect(out.state).toBe('PAUSED');

    const draft = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('DRAFT') });
    const s2 = setupOps(draft.impl);
    const error = errorOf(await s2.server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'set_state', state: 'ACTIVE', confirmed: true }));
    expect(error.code).toBe('invalid_event_state');
    expect(error.message).toContain('publish');
    expect(draft.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('set_state: needs state, and refuses state for other actions; already-in-state is a no-op', async () => {
    const { impl } = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('PAUSED') });
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'set_state' })).code).toBe('state_required');
    expect(errorOf(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'hide', state: 'PAUSED' })).code).toBe('param_not_applicable');
    const noop = parse(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'set_state', state: 'PAUSED' })) as Json;
    expect(noop.unchanged).toBe(true);
  });

  it('clone: warns that the copy is live and returns the new id and url only', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/events/${EVENT_ID}`]: eventDoc('ACTIVE'),
      [`POST ${API}/events/${EVENT_ID}/clone`]: { id: 'new-event', url: 'https://x/e/copy', tickets: [1, 2] },
    });
    const { server } = setupOps(impl);
    const refused = errorOf(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'clone' }));
    expect(refused.message).toContain('LIVE and on sale');
    const out = parse(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'clone', confirmed: true })) as Json;
    expect(out.new_event).toEqual({ id: 'new-event', url: 'https://x/e/copy' });
    expect(out.note).toContain('LIVE');
  });

  it('an event of another organization is a 404', async () => {
    const { impl } = routedFetch({ [`GET ${API}/events/${EVENT_ID}`]: eventDoc('DRAFT'), [`POST ${API}/events/${EVENT_ID}/publish`]: status(404, { message: 'Not found' }) });
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_event_lifecycle', { event_id: EVENT_ID, action: 'publish', confirmed: true })).type).toBe('not_found');
  });
});

describe('nevent_update_event_assistant_content', () => {
  const url = `${API}/events/${EVENT_ID}/assistant-content`;

  it('sends only the fields given; min_age and access_rules need no confirmation', async () => {
    const { impl, calls } = routedFetch({ [`PUT ${url}`]: {} });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_update_event_assistant_content', { event_id: EVENT_ID, min_age: 18, access_rules: 'ID required' })) as Json;
    expect(calls[0]!.body).toEqual({ minAge: 18, accessRules: 'ID required' });
    expect(out.updated).toEqual(['minAge', 'accessRules']);
  });

  it('faqs replace the whole list: confirmation first, including clearing them', async () => {
    const { impl, calls } = routedFetch({ [`PUT ${url}`]: {} });
    const { server } = setupOps(impl);
    const refused = errorOf(
      await server.invoke('nevent_update_event_assistant_content', { event_id: EVENT_ID, faqs: [{ question: 'Q?', answer: 'A.' }] })
    );
    expect(refused.code).toBe('confirmation_required');
    expect(refused.message).toContain('REPLACED');
    const clear = errorOf(await server.invoke('nevent_update_event_assistant_content', { event_id: EVENT_ID, faqs: [] }));
    expect(clear.message).toContain('ALL the FAQs');
    expect(calls).toHaveLength(0);

    await server.invoke('nevent_update_event_assistant_content', { event_id: EVENT_ID, faqs: [{ question: 'Q?', answer: 'A.', extra: 'x' }], confirmed: true });
    expect(calls[0]!.body).toEqual({ faqs: [{ question: 'Q?', answer: 'A.' }] });
  });

  it('refuses an empty update', async () => {
    const { impl } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_update_event_assistant_content', { event_id: EVENT_ID })).code).toBe('nothing_to_update');
  });
});

describe('nevent_create_coupons', () => {
  const coupon = { id: 'c1', eventId: EVENT_ID, code: 'WELCOME', name: 'WELCOME', discountType: 'percentage', discountValue: 10, usesLimit: 0, currentUses: 0, tenantId: 't', createdBy: 'u' };

  it('single coupon: checks the code against the event, then POSTs the nev-api body', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/${EVENT_ID}/coupons/paginated`]: { content: [{ code: 'OTHER' }], totalPages: 1 },
      [`POST ${API}/events/${EVENT_ID}/coupons`]: coupon,
    });
    const { server } = setupOps(impl);
    const out = parse(
      await server.invoke('nevent_create_coupons', { event_id: EVENT_ID, code: 'WELCOME', discount_type: 'percentage', discount_value: 10, uses_limit: 5, restricted_ticket_types: ['t1'] })
    ) as Json;
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({
      code: 'WELCOME',
      name: 'WELCOME',
      discountType: 'percentage',
      discountValue: 10,
      usesLimit: 5,
      hasRestrictions: true,
      restrictedTicketTypes: ['t1'],
    });
    expect(out.coupons[0]).not.toHaveProperty('createdBy');
    expect(out.coupons[0].code).toBe('WELCOME');
  });

  it('single coupon: a code that already exists (any case) is refused, because nev-api would not catch it', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${EVENT_ID}/coupons/paginated`]: { content: [{ code: 'welcome' }], totalPages: 1 } });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_create_coupons', { event_id: EVENT_ID, code: 'WELCOME', discount_type: 'percentage', discount_value: 10 }));
    expect(error.code).toBe('coupon_code_exists');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('bulk: POSTs /coupons/bulk with uses_limit and returns the generated codes', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${API}/events/${EVENT_ID}/coupons/bulk`]: { totalCreated: 2, totalRequested: 2, coupons: [{ ...coupon, code: 'AAA' }, { ...coupon, code: 'BBB' }], errors: [] },
    });
    const { server } = setupOps(impl);
    const out = parse(
      await server.invoke('nevent_create_coupons', { event_id: EVENT_ID, quantity: 2, name: 'Promo', discount_type: 'fixed', discount_value: 5, uses_limit: 1 })
    ) as Json;
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ quantity: 2, name: 'Promo', discountType: 'fixed', discountValue: 5, usesLimit: 1 });
    expect(out.total_created).toBe(2);
    expect(out.coupons.map((c: Json) => c.code)).toEqual(['AAA', 'BBB']);
  });

  it.each([
    [{ discount_type: 'percentage', discount_value: 10 }, 'code_or_quantity_required'],
    [{ code: 'ABC', quantity: 3, discount_type: 'percentage', discount_value: 10 }, 'param_not_applicable'],
    [{ code: 'ABC', discount_type: 'percentage', discount_value: 150, uses_limit: 1 }, 'invalid_discount'],
    [{ code: 'ABC', discount_type: 'fixed', discount_value: 2.5, uses_limit: 1 }, 'invalid_discount'],
    [{ quantity: 5, discount_type: 'percentage', discount_value: 10 }, 'uses_limit_required'],
    [{ quantity: 5, discount_type: 'percentage', discount_value: 10, uses_limit: 0 }, 'uses_limit_required'],
  ])('validates what nev-api does not: %j', async (extra, code) => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_create_coupons', { event_id: EVENT_ID, ...extra })).code).toBe(code);
    expect(calls).toHaveLength(0);
  });
});

describe('nevent_create_coupons: high-risk coupons need confirmed=true', () => {
  const coupon = { id: 'c1', eventId: EVENT_ID, code: 'FREE100', discountType: 'percentage', discountValue: 100, usesLimit: 1 };
  const typesUrl = `GET ${API}/events/${EVENT_ID}/tickets/types`;
  const codesUrl = `GET ${API}/events/${EVENT_ID}/coupons/paginated`;
  const base = { event_id: EVENT_ID, code: 'PROMO10', discount_type: 'percentage', discount_value: 10, uses_limit: 5 };

  async function expectPreview(extra: Json, routes: Record<string, unknown>, mention: RegExp) {
    const { impl, calls } = routedFetch({ [codesUrl]: { content: [], totalPages: 1 }, ...routes });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_create_coupons', { ...base, ...extra }));
    expect(error.code).toBe('confirmation_required');
    expect(error.param).toBe('confirmed');
    expect(error.message).toMatch(mention);
    expect(error.message).toContain('NOTHING WAS CHANGED');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  }

  it('percentage 100: previews and creates nothing', async () => {
    await expectPreview({ discount_value: 100 }, {}, /100 % discount/);
  });

  it('single coupon with unlimited uses (0 or omitted): previews and creates nothing', async () => {
    await expectPreview({ uses_limit: 0 }, {}, /UNLIMITED/);
    await expectPreview({ uses_limit: undefined }, {}, /UNLIMITED/);
  });

  it('bulk with more than 1000 uses per coupon: previews and creates nothing', async () => {
    await expectPreview({ code: undefined, quantity: 3, uses_limit: 1001 }, {}, /1001 times/);
  });

  it('fixed discount reaching the CHEAPEST priced ticket type (prices are in cents): previews', async () => {
    await expectPreview(
      { discount_type: 'fixed', discount_value: 30 },
      { [typesUrl]: [{ id: 'a', regularPrice: 3000 }, { id: 'b', regularPrice: 5000 }, { id: 'old', regularPrice: 100, deletedAt: '2026-01-01T00:00:00' }] },
      /30 euros covers the full price of a ticket \(the cheapest ticket type it applies to costs 30 euros\)/
    );
  });

  it('a fixed discount between the cheapest and the dearest ticket still needs confirmation (it frees the cheap one)', async () => {
    await expectPreview(
      { discount_type: 'fixed', discount_value: 40 },
      { [typesUrl]: [{ id: 'a', regularPrice: 3000 }, { id: 'b', regularPrice: 5000 }] },
      /covers the full price of a ticket/
    );
  });

  it('free types (price 0) and switched-off types are ignored when looking for the cheapest price', async () => {
    const { impl, calls } = routedFetch({
      [codesUrl]: { content: [], totalPages: 1 },
      [typesUrl]: [{ id: 'free', regularPrice: 0 }, { id: 'off', regularPrice: 500, active: false }, { id: 'a', regularPrice: 3000 }, { id: 'b', regularPrice: 5000 }],
      [`POST ${API}/events/${EVENT_ID}/coupons`]: { ...coupon, discountType: 'fixed', discountValue: 29 },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_create_coupons', { ...base, discount_type: 'fixed', discount_value: 29 })) as Json;
    expect(out.done).toBe(true);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('fixed discount below the cheapest price needs no confirmation', async () => {
    const { impl, calls } = routedFetch({
      [codesUrl]: { content: [], totalPages: 1 },
      [typesUrl]: [{ id: 'a', regularPrice: 3000 }, { id: 'b', regularPrice: 5000 }],
      [`POST ${API}/events/${EVENT_ID}/coupons`]: { ...coupon, discountType: 'fixed', discountValue: 29 },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_create_coupons', { ...base, discount_type: 'fixed', discount_value: 29 })) as Json;
    expect(out.done).toBe(true);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('only the ticket types the coupon is restricted to count for the price check', async () => {
    const { impl } = routedFetch({
      [codesUrl]: { content: [], totalPages: 1 },
      [typesUrl]: [{ id: 'cheap', regularPrice: 1000 }, { id: 'vip', regularPrice: 20000 }],
      [`POST ${API}/events/${EVENT_ID}/coupons`]: coupon,
    });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_create_coupons', { ...base, discount_type: 'fixed', discount_value: 10, restricted_ticket_types: ['cheap'] }));
    expect(error.code).toBe('confirmation_required');
  });

  it('when prices cannot be read, a fixed discount of 100 euros or more needs confirmation and a smaller one does not', async () => {
    await expectPreview({ discount_type: 'fixed', discount_value: 100 }, {}, /could not be read/);
    const { impl } = routedFetch({ [codesUrl]: { content: [], totalPages: 1 }, [`POST ${API}/events/${EVENT_ID}/coupons`]: coupon });
    const { server } = setupOps(impl);
    expect(parse(await server.invoke('nevent_create_coupons', { ...base, discount_type: 'fixed', discount_value: 99 })).done).toBe(true);
  });

  it('with confirmed=true the coupon is created', async () => {
    const { impl, calls } = routedFetch({ [codesUrl]: { content: [], totalPages: 1 }, [`POST ${API}/events/${EVENT_ID}/coupons`]: coupon });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_create_coupons', { ...base, discount_value: 100, uses_limit: 0, confirmed: true })) as Json;
    expect(out.done).toBe(true);
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({ discountValue: 100, usesLimit: 0 });
  });

  it('an existing code is reported before asking for consent', async () => {
    const { impl } = routedFetch({ [codesUrl]: { content: [{ code: 'PROMO10' }], totalPages: 1 } });
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_create_coupons', { ...base, discount_value: 100 })).code).toBe('coupon_code_exists');
  });

  it('a low-risk coupon does not read ticket prices', async () => {
    const { impl, calls } = routedFetch({ [codesUrl]: { content: [], totalPages: 1 }, [`POST ${API}/events/${EVENT_ID}/coupons`]: coupon });
    const { server } = setupOps(impl);
    await server.invoke('nevent_create_coupons', base);
    expect(calls.some((c) => c.url.pathname.endsWith('/tickets/types'))).toBe(false);
  });
});

describe('nevent_list_coupons (READ)', () => {
  it('list: paginates with an allow-listed sort and projects coupons', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/${EVENT_ID}/coupons/paginated`]: {
        content: [{ id: 'c1', code: 'AAA', discountType: 'fixed', discountValue: 5, usesLimit: 0, currentUses: 3, deletedAt: null, modifiedBy: 'u' }],
        totalElements: 1,
        totalPages: 1,
        number: 0,
      },
    });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_list_coupons', { event_id: EVENT_ID, sort_by: 'currentUses', sort_dir: 'asc', page_size: 10 })) as Json;
    expect(calls[0]!.url.searchParams.get('sortBy')).toBe('currentUses');
    expect(calls[0]!.url.searchParams.get('sortDir')).toBe('asc');
    expect(calls[0]!.url.searchParams.get('size')).toBe('10');
    expect(out.coupons[0]).toEqual({ id: 'c1', code: 'AAA', discountType: 'fixed', discountValue: 5, usesLimit: 0, currentUses: 3 });
    expect(out.totalElements).toBe(1);
  });

  it('export returns the temporary link and an instruction, never the file', async () => {
    const { impl } = routedFetch({ [`GET ${API}/events/${EVENT_ID}/coupons/export`]: { url: 'https://s3.example/coupons.xlsx?sig=1' } });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_export_coupons', { event_id: EVENT_ID })) as Json;
    expect(out.download_url).toBe('https://s3.example/coupons.xlsx?sig=1');
    expect(out.note).toContain('do not try to fetch');
  });

  it('the listing never calls the export endpoint', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${EVENT_ID}/coupons/paginated`]: { content: [], totalElements: 0, totalPages: 0, number: 0 } });
    const { server } = setupOps(impl);
    await server.invoke('nevent_list_coupons', { event_id: EVENT_ID, view: 'export' });
    expect(calls.map((c) => c.url.pathname)).toEqual([`/events/${EVENT_ID}/coupons/paginated`]);
  });
});

describe('nevent_invite_attendees', () => {
  const url = `${API}/events/${EVENT_ID}/attendants/invite`;
  const attendantsUrl = `GET ${API}/events/${EVENT_ID}/attendants`;
  /** Attendee list double: `holders` already have a ticket; the search is a substring match like nev-api's. */
  const attendants = (holders: string[]) => (u: URL) => {
    const term = (u.searchParams.get('search') ?? '').toLowerCase();
    const content = holders.filter((h) => h.toLowerCase().includes(term)).map((email) => ({ ticketId: `tk-${email}`, email }));
    return { content, totalElements: content.length, number: 0 };
  };
  const args = (invitees: Json[], extra: Json = {}) => ({
    event_id: EVENT_ID,
    ticket_type_id: 'tt1',
    invitees,
    notify_invitees: true,
    confirmed: true,
    ...extra,
  });

  it('invites one by one with the nev-api cart shape and an explicit notifyUser', async () => {
    const { impl, calls } = routedFetch({ [`POST ${url}`]: {}, [attendantsUrl]: attendants([]) });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_invite_attendees', args([{ email: 'ana.garcia@example.com', quantity: 2 }, { email: 'bob@example.com' }]))) as Json;
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toEqual({
      email: 'ana.garcia@example.com',
      notifyUser: true,
      cartCreation: { eventId: EVENT_ID, language: 'es', items: [{ id: 'tt1', type: 'ticket', quantity: 2, upsell: [], upgrade: false }] },
    });
    expect(posts[1]!.body.cartCreation.items[0].quantity).toBe(1);
    expect(out).toMatchObject({ invited: 2, failed: 0, not_attempted: 0, skipped_existing: 0 });
    expect(out.note).toBeUndefined();
    // addresses come back masked
    expect(JSON.stringify(out)).not.toContain('ana.garcia@example.com');
    expect(out.results[0].email).toBe('a***@example.com');
  });

  it('notify_invitees=false is sent as false (never left null)', async () => {
    const { impl, calls } = routedFetch({ [`POST ${url}`]: {}, [attendantsUrl]: attendants([]) });
    const { server } = setupOps(impl);
    await server.invoke('nevent_invite_attendees', args([{ email: 'a@example.com' }], { notify_invitees: false }));
    expect(calls.find((c) => c.method === 'POST')!.body.notifyUser).toBe(false);
  });

  it('looks each address up in the attendee list first (exact address, any case) and skips who already has a ticket', async () => {
    const { impl, calls } = routedFetch({ [`POST ${url}`]: {}, [attendantsUrl]: attendants(['Ana@Example.com', 'xana@example.com.au']) });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_invite_attendees', args([{ email: 'ana@example.com' }, { email: 'bob@example.com' }]))) as Json;
    const lookups = calls.filter((c) => c.method === 'GET');
    expect(lookups.map((c) => c.url.searchParams.get('search'))).toEqual(['ana@example.com', 'bob@example.com']);
    expect(lookups[0]!.url.searchParams.get('size')).toBe('50');
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.body.email)).toEqual(['bob@example.com']);
    expect(out).toMatchObject({ invited: 1, skipped_existing: 1, failed: 0 });
    expect(out.results.map((r: Json) => r.status)).toEqual(['skipped_existing', 'invited']);
    expect(out.results[0].error_code).toBe('already_has_ticket');
    expect(out.skipped_note).toContain('allow_duplicates=true');
    expect(JSON.stringify(out)).not.toContain('ana@example.com');
  });

  it('a substring hit is not a ticket: "ana@example.com" is not "xana@example.com.au"', async () => {
    const { impl, calls } = routedFetch({ [`POST ${url}`]: {}, [attendantsUrl]: attendants(['xana@example.com.au']) });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_invite_attendees', args([{ email: 'ana@example.com' }]))) as Json;
    expect(out.invited).toBe(1);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('allow_duplicates=true skips the lookup and invites anyway', async () => {
    const { impl, calls } = routedFetch({ [`POST ${url}`]: {}, [attendantsUrl]: attendants(['ana@example.com']) });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_invite_attendees', args([{ email: 'ana@example.com' }], { allow_duplicates: true }))) as Json;
    expect(calls.some((c) => c.method === 'GET')).toBe(false);
    expect(out).toMatchObject({ invited: 1, skipped_existing: 0 });
  });

  it('everyone already has a ticket: nothing is created and it is not an error', async () => {
    const { impl, calls } = routedFetch({ [attendantsUrl]: attendants(['ana@example.com']) });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_invite_attendees', args([{ email: 'ana@example.com' }]))) as Json;
    expect(out).toMatchObject({ invited: 0, skipped_existing: 1 });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('an inconclusive lookup (more similar attendees than were read, none exact) invites nobody for that address', async () => {
    const { impl, calls } = routedFetch({
      [`POST ${url}`]: {},
      [attendantsUrl]: () => ({ content: [{ email: 'other1@example.com' }], totalElements: 120 }),
    });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_invite_attendees', args([{ email: 'a@example.com' }])));
    expect(error.code).toBe('duplicate_check_inconclusive');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('a lookup refused with 403 stops the rest and invites nobody (it never falls back to inviting blind)', async () => {
    const { impl, calls } = routedFetch({ [`POST ${url}`]: {}, [attendantsUrl]: status(403, { message: 'Forbidden' }) });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_invite_attendees', args([{ email: 'a@example.com' }, { email: 'b@example.com' }])));
    expect(error.message).toContain('No invitation was created');
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('does not claim that nev-api rejects duplicates with a 409; says that re-inviting creates more tickets', () => {
    const { server } = setupOps(routedFetch({}).impl);
    const description = server.descriptions['nevent_invite_attendees']!;
    expect(description).not.toMatch(/refuses someone already invited/);
    expect(description).toContain('does NOT refuse');
    expect(description).toContain('ADDITIONAL tickets');
    expect(description).toContain('do NOT retry the whole list');
  });

  it('reports a partial result with retry guidance: a 400 on one does not stop the rest, a 403 stops the rest', async () => {
    let n = 0;
    const { impl, calls } = routedFetch({
      [attendantsUrl]: attendants([]),
      [`POST ${url}`]: (_u: URL, call: { body: Json }) => {
        n++;
        if (call.body.email === 'bad@example.com') return status(400, { message: 'Invalid cart for bad@example.com', code: 'INVALID_CART' });
        if (n >= 3) return status(403, { message: 'Forbidden' });
        return {};
      },
    });
    const { server } = setupOps(impl);
    const out = parse(
      await server.invoke(
        'nevent_invite_attendees',
        args([{ email: 'a@example.com' }, { email: 'bad@example.com' }, { email: 'c@example.com' }, { email: 'd@example.com' }])
      )
    ) as Json;
    expect(out.invited).toBe(1);
    expect(out.results.map((r: Json) => r.status)).toEqual(['invited', 'failed', 'failed', 'not_attempted']);
    expect(out.results[1].error_code).toBe('INVALID_CART');
    expect(out.results[1].error).not.toContain('bad@example.com');
    expect(out.note).toContain('Do NOT retry the whole list');
    expect(out.note).toContain('"failed" or "not_attempted"');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(3);
  });

  it('when nothing worked it is an error, so the model does not report success', async () => {
    const { impl } = routedFetch({ [attendantsUrl]: attendants([]), [`POST ${url}`]: status(404, { message: 'Ticket type not found' }) });
    const { server } = setupOps(impl);
    const error = errorOf(await server.invoke('nevent_invite_attendees', args([{ email: 'a@example.com' }])));
    expect(error.message).toContain('No invitation was created');
  });

  it('refuses the same e-mail twice', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_invite_attendees', args([{ email: 'a@example.com' }, { email: 'A@Example.com' }]))).code).toBe('duplicate_invitee');
    expect(calls).toHaveLength(0);
  });

  it('maskEmail keeps the domain and one letter', () => {
    expect(maskEmail('ana@example.com')).toBe('a***@example.com');
    expect(maskEmail('nonsense')).toBe('[email]');
  });
});

describe('nevent_ticket_support', () => {
  it('resend POSTs /tickets/{id}/resend with no body', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/tickets/tk1/resend`]: {} });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_ticket_support', { action: 'resend', ticket_id: 'tk1', confirmed: true })) as Json;
    expect(calls[0]!.body).toBeUndefined();
    expect(out).toEqual({ action: 'resend', ticket_id: 'tk1', done: true });
  });

  it('assign uses the ADMIN route /assign/change (the /assign route needs to own the ticket)', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/tickets/tk1/assign/change`]: {} });
    const { server } = setupOps(impl);
    const out = parse(await server.invoke('nevent_ticket_support', { action: 'assign', ticket_id: 'tk1', email: 'new@example.com', confirmed: true })) as Json;
    expect(calls[0]!.url.pathname).toBe('/tickets/tk1/assign/change');
    expect(calls[0]!.body).toEqual({ email: 'new@example.com' });
    expect(JSON.stringify(out)).not.toContain('new@example.com');
  });

  it('assign needs an e-mail, resend refuses one (a resend cannot be redirected)', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_ticket_support', { action: 'assign', ticket_id: 'tk1', confirmed: true })).code).toBe('email_required');
    expect(errorOf(await server.invoke('nevent_ticket_support', { action: 'resend', ticket_id: 'tk1', email: 'x@example.com', confirmed: true })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  it('a ticket of another organization is a 404', async () => {
    const { impl } = routedFetch({ [`POST ${API}/tickets/tk1/resend`]: status(404, { message: 'Ticket not found' }) });
    const { server } = setupOps(impl);
    expect(errorOf(await server.invoke('nevent_ticket_support', { action: 'resend', ticket_id: 'tk1', confirmed: true })).type).toBe('not_found');
  });
});

describe('audit line of an executed action', () => {
  it('carries ids and the action only: no e-mail, name, code or text', async () => {
    const spy = vi.spyOn(logger, 'info');
    try {
      const { impl } = routedFetch({
        [`POST ${API}/tickets/tk1/assign/change`]: {},
        [`PATCH ${API}/users/u1/admin/personal-data`]: {},
        [`POST ${API}/events/${EVENT_ID}/attendants/invite`]: {},
        [`GET ${API}/events/${EVENT_ID}/attendants`]: { content: [], totalElements: 0 },
      });
      const { server } = setupOps(impl);
      await server.invoke('nevent_ticket_support', { action: 'assign', ticket_id: 'tk1', email: 'new.owner@example.com', confirmed: true });
      await server.invoke('nevent_update_contact', { user_id: 'u1', personal_data: { name: 'Zoe', phone: '600999888' } });
      await server.invoke('nevent_invite_attendees', {
        event_id: EVENT_ID,
        ticket_type_id: 'tt1',
        invitees: [{ email: 'guest@example.com' }],
        notify_invitees: false,
        confirmed: true,
      });
      const lines = spy.mock.calls.map((c) => c[0]).filter((o) => (o as Json)?.event === 'action_executed') as Json[];
      expect(lines.map((l) => l.tool)).toEqual(['nevent_ticket_support', 'nevent_update_contact', 'nevent_invite_attendees']);
      const text = JSON.stringify(lines);
      expect(text).not.toMatch(/@|Zoe|600999888/);
      expect(lines[0]).toMatchObject({ action: 'assign', ticketId: 'tk1' });
      expect(lines[1]).toMatchObject({ userId: 'u1', sections: ['personal_data'] });
      expect(lines[2]).toMatchObject({ eventId: EVENT_ID, requested: 1, invited: 1, notified: false });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('event details expose the assistant content that nevent_update_event_assistant_content replaces', () => {
  it('returns access rules and the FAQs (question and answer only)', () => {
    const out = projectEventDetails({
      event: {
        id: EVENT_ID,
        state: 'ACTIVE',
        description: { name: 'Big Night' },
        accessRules: 'ID required',
        faqs: [{ question: 'Q?', answer: 'A.', internal: 'x' }],
      },
    }) as Json;
    expect(out.accessRules).toBe('ID required');
    expect(out.faqs.items).toEqual([{ question: 'Q?', answer: 'A.' }]);
    expect(out.faqs.total).toBe(1);
  });
});
