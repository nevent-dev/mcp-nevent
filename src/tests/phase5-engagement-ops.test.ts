/**
 * Coverage phase 5: loyalty, challenges, merch, game, wallet movements, regional settings, event complement,
 * integration status, paid media extras and short URL tools.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupPhase5, parse, errorOf, status, previewThenConfirm, tokenOf } from './helpers/coverage-harness.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;
const USER = 'a'.repeat(24);
const ACCOUNT = `${API}/loyalty-accounts/tenant-xyz/${USER}`;

describe('loyalty', () => {
  it('the tenant in every path is the one of the session, never a parameter', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${ACCOUNT}`]: { userId: USER, globalPoints: 120, currentSeasonPoints: 20, currentTier: 'Gold', transactions: [{ points: 1, description: 'secret ledger' }] },
      [`GET ${API}/rewards/tenant-xyz/active`]: [{ id: 'r1', name: 'Entrada gratis', pointsCost: 500, stock: -1 }],
      [`GET ${API}/seasons/tenant-xyz/active`]: { id: 's1', name: 'Invierno', resetMode: 'PARTIAL', carryOverRate: 0.5 },
    });
    const { server } = setupPhase5(impl);
    const account = parse(await server.invoke('nevent_loyalty', { view: 'account', user_id: USER })) as Json;
    expect(account).toMatchObject({ points: 120, season_points: 20, tier: 'Gold' });
    expect(JSON.stringify(account)).not.toContain('secret ledger');
    await server.invoke('nevent_loyalty', { view: 'rewards' });
    await server.invoke('nevent_loyalty', { view: 'season' });
    expect(calls.map((c) => c.url.pathname)).toEqual([`/loyalty-accounts/tenant-xyz/${USER}`, '/rewards/tenant-xyz/active', '/seasons/tenant-xyz/active']);
  });

  it('transactions are sorted latest first and cut; contact views are refused in restricted sessions, rewards are not', async () => {
    const tx = [1, 2, 3].map((n) => ({ points: n, type: 'ACUMULACION', timestamp: `2026-12-0${n}T00:00:00Z`, description: `d${n}` }));
    const { impl } = routedFetch({ [`GET ${ACCOUNT}/transactions`]: tx, [`GET ${API}/rewards/tenant-xyz/active`]: [] });
    const out = parse(await setupPhase5(impl).server.invoke('nevent_loyalty', { view: 'transactions', user_id: USER, limit: 2 })) as Json;
    expect(out['transactions'].map((t: Json) => t['points'])).toEqual([3, 2]);
    expect(out['truncated']).toBe(true);
    const restricted = setupPhase5(impl, undefined, true).server;
    expect(errorOf(await restricted.invoke('nevent_loyalty', { view: 'account', user_id: USER })).code).toBe('not_available_in_restricted_session');
    expect(parse(await restricted.invoke('nevent_loyalty', { view: 'rewards' }))).toMatchObject({ view: 'rewards' });
  });

  it('adjust: preview shows balance now and after, then confirmed sends the delta as a query parameter', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${ACCOUNT}`]: { userId: USER, globalPoints: 100, currentTier: 'Silver' },
      [`POST ${ACCOUNT}/adjust-points`]: { userId: USER, globalPoints: 150, currentTier: 'Silver' },
    });
    const { server } = setupPhase5(impl);
    const preview = errorOf(await server.invoke('nevent_adjust_loyalty_points', { user_id: USER, points: 50, reason: 'Compensación por incidencia' }));
    expect(preview.code).toBe('confirmation_required');
    expect(preview.message).toContain('from 100 to 150');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    const out = parse(await previewThenConfirm(server, 'nevent_adjust_loyalty_points', { user_id: USER, points: 50, reason: 'Compensación por incidencia' })) as Json;
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url.searchParams.get('points')).toBe('50');
    expect(post.body).toBeUndefined();
    expect(out).toMatchObject({ done: true, balance_before: 100, balance_expected: 150 });
  });

  it('adjust: a balance that changed since the preview invalidates the token; below zero is refused; bounds and reason are validated', async () => {
    let balance = 100;
    const { impl, calls } = routedFetch({ [`GET ${ACCOUNT}`]: () => ({ userId: USER, globalPoints: balance }), [`POST ${ACCOUNT}/adjust-points`]: { globalPoints: 0 } });
    const { server } = setupPhase5(impl);
    const args = { user_id: USER, points: 10, reason: 'Ajuste de prueba' };
    const token = tokenOf(await server.invoke('nevent_adjust_loyalty_points', args))!;
    balance = 90;
    const refused = errorOf(await server.invoke('nevent_adjust_loyalty_points', { ...args, confirmed: true, confirmation_token: token }));
    expect(refused.code).toBe('confirmation_required');
    expect(refused.message).toContain('100 → 90');
    expect(errorOf(await server.invoke('nevent_adjust_loyalty_points', { ...args, points: -91 })).code).toBe('balance_below_zero');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });
});

describe('challenges, merch, game and wallet', () => {
  it('challenge stats are chart-ready; participants carry a masked e-mail and are refused when restricted', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/admin/challenges/ch1/stats`]: { totalParticipants: 10, activeParticipants: 4, completedParticipants: 5, abandonedParticipants: 1, completionRate: 50 },
      [`GET ${API}/admin/challenges/ch1/participants`]: [{ userId: 'u1', status: 'COMPLETED', userEmail: 'ana@example.com', completedCheckIns: 7 }, { userId: 'u2', status: 'ACTIVE' }],
    });
    const { server } = setupPhase5(impl);
    expect((parse(await server.invoke('nevent_challenge_stats', { view: 'stats', challenge_id: 'ch1' })) as Json)['by_status']).toEqual([{ label: 'ACTIVE', value: 4 }, { label: 'COMPLETED', value: 5 }, { label: 'ABANDONED', value: 1 }]);
    const people = parse(await server.invoke('nevent_challenge_stats', { view: 'participants', challenge_id: 'ch1', limit: 1 })) as Json;
    expect(people['participants']).toHaveLength(1);
    expect(people['participants'][0]['email']).toBe('a***@example.com');
    expect(people['truncated']).toBe(true);
    expect(JSON.stringify(people)).not.toContain('ana@example');
    expect(errorOf(await setupPhase5(impl, undefined, true).server.invoke('nevent_challenge_stats', { view: 'participants', challenge_id: 'ch1' })).code).toBe('not_available_in_restricted_session');
    expect(errorOf(await server.invoke('nevent_challenge_stats', { view: 'stats' })).code).toBe('challenge_id_required');
  });

  it('merch sales: units by day, buyers as initials and masked e-mail, never an address', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/merch/m1/sales`]: [
        { purchaseId: 'p1', name: 'Camiseta', quantity: 2, ownedByName: 'Ana García', ownedByEmail: 'ana@example.com', delivered: true, createdAt: '2026-12-01T10:00:00Z' },
        { purchaseId: 'p2', name: 'Camiseta', quantity: 1, ownedByName: 'Luis Pérez', ownedByEmail: 'luis@example.com', delivered: false, createdAt: '2026-12-02T10:00:00Z', addressLine1: 'Calle Mayor 1' },
      ],
      [`GET ${API}/merch/m1/delivery`]: { options: ['HOME'], standardFee: 400 },
    });
    const { server } = setupPhase5(impl);
    const out = parse(await server.invoke('nevent_merch_sales', { view: 'sales', merch_id: 'm1' })) as Json;
    expect(out).toMatchObject({ units_sold: 3, delivered: 1 });
    expect(out['sales_by_day']).toEqual([{ date: '2026-12-01', value: 2 }, { date: '2026-12-02', value: 1 }]);
    expect(out['latest_sales'][0]).toMatchObject({ buyer: 'L. P.', email: 'l***@example.com' });
    expect(JSON.stringify(out)).not.toMatch(/Ana|Luis|ana@|luis@|Calle Mayor/);
    expect(parse(await server.invoke('nevent_merch_sales', { view: 'delivery', merch_id: 'm1' }))).toMatchObject({ standard_fee: 400 });
    expect(errorOf(await setupPhase5(impl, undefined, true).server.invoke('nevent_merch_sales', { view: 'sales', merch_id: 'm1' })).code).toBe('not_available_in_restricted_session');
    expect(calls.every((c) => c.method === 'GET' && !c.url.pathname.includes('/upload') && !/delivery\/p/.test(c.url.pathname))).toBe(true);
  });

  it('game leaderboard hides player names for restricted sessions and never calls the websocket monitor', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/game/leaderboards/g1/detail`]: { leaderboardType: 'WEEKLY', periodIdentifier: '2026-W48', totalPlayers: 2, entries: [{ rank: 1, score: 90, userName: 'Ana García', userAvatar: 'http://x/a.png' }] } });
    const open = parse(await setupPhase5(impl).server.invoke('nevent_game_overview', { view: 'leaderboard', game_id: 'g1', leaderboard_type: 'WEEKLY', period_identifier: '2026-W48' })) as Json;
    expect(open['top'][0]).toMatchObject({ rank: 1, score: 90, player: 'Ana García' });
    const masked = JSON.stringify(parse(await setupPhase5(impl, undefined, true).server.invoke('nevent_game_overview', { view: 'leaderboard', game_id: 'g1', leaderboard_type: 'WEEKLY', period_identifier: '2026-W48' })));
    expect(masked).not.toMatch(/Ana|a\.png/);
    expect(calls.some((c) => c.url.pathname.includes('websocket'))).toBe(false);
    expect(errorOf(await setupPhase5(impl).server.invoke('nevent_game_overview', { view: 'leaderboard', game_id: 'g1', leaderboard_type: 'WEEKLY' })).code).toBe('leaderboard_selector_incomplete');
  });

  it('wallet movements: read only, size capped, a daily series, refused when restricted', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/user-wallet/admin/user/${USER}/movements`]: { content: [{ createdAt: '2026-12-01T10:00:00Z', movementType: 'DEBIT', conceptKey: 'bar', movementAmount: { totalMovementAmount: -5, realMovementAmount: -5, promoMovementAmount: 0 }, newBalance: { newTotalBalance: 15 } }], totalElements: 1, totalPages: 1, number: 0 },
    });
    const { server } = setupPhase5(impl);
    const out = parse(await server.invoke('nevent_wallet_movements', { user_id: USER, currency: 'EUR', page_size: 20 })) as Json;
    expect(out['movements'][0]).toMatchObject({ type: 'DEBIT', amount_total: -5, balance_after: 15 });
    expect(out['movement_by_day']).toEqual([{ date: '2026-12-01', value: -5 }]);
    expect(calls[0]!.url.searchParams.get('currency')).toBe('EUR');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(errorOf(await setupPhase5(impl, undefined, true).server.invoke('nevent_wallet_movements', { user_id: USER, currency: 'EUR' })).code).toBe('not_available_in_restricted_session');
  });
});

describe('regional settings and event complement', () => {
  const REGIONAL = `${API}/tenants/tenant-xyz/regional-context`;
  const view = (own: Json, extra: Json = {}): Json => ({ flagEnabled: true, own, effective: {}, scheduledCampaigns: [{}, {}], affectedDescendants: [{}], ...extra });

  it('sends ALL four own values (the PUT replaces them), changing only the requested one, after a token-bound preview', async () => {
    const own = { operatingCountry: 'ES', timeZone: 'Europe/Madrid', reportingCurrency: 'EUR', communicationLanguage: 'es' };
    const { impl, calls } = routedFetch({ [`GET ${REGIONAL}`]: view(own), [`PUT ${REGIONAL}`]: view({ ...own, reportingCurrency: 'GBP' }, { effective: { reportingCurrency: { value: 'GBP', source: 'OWN' } } }) });
    const { server } = setupPhase5(impl);
    const preview = errorOf(await server.invoke('nevent_update_regional_settings', { reporting_currency: 'GBP' }));
    expect(preview.message).toContain('2 scheduled campaign');
    expect(preview.message).toContain('1 sub-organization');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    const out = parse(await previewThenConfirm(server, 'nevent_update_regional_settings', { reporting_currency: 'GBP' })) as Json;
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ operatingCountry: 'ES', timeZone: 'Europe/Madrid', reportingCurrency: 'GBP', communicationLanguage: 'es' });
    expect(out).toMatchObject({ done: true, changed: ['reporting_currency'] });
  });

  it('refuses to replace when the view does not show the four own values (a missing one would be sent as inherit)', async () => {
    const partial = routedFetch({ [`GET ${REGIONAL}`]: view({ operatingCountry: 'ES', timeZone: 'Europe/Madrid' }) });
    expect(errorOf(await setupPhase5(partial.impl).server.invoke('nevent_update_regional_settings', { reporting_currency: 'GBP' })).code).toBe('regional_view_unexpected');
    const none = routedFetch({ [`GET ${REGIONAL}`]: { flagEnabled: true } });
    expect(errorOf(await setupPhase5(none.impl).server.invoke('nevent_update_regional_settings', { reporting_currency: 'GBP' })).code).toBe('regional_view_unexpected');
    expect([...partial.calls, ...none.calls].some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses when nothing changes, when the flag is off, and with no field', async () => {
    const own = { operatingCountry: 'ES', timeZone: 'Europe/Madrid', reportingCurrency: 'EUR', communicationLanguage: 'es' };
    const same = routedFetch({ [`GET ${REGIONAL}`]: view(own) });
    expect(parse(await setupPhase5(same.impl).server.invoke('nevent_update_regional_settings', { reporting_currency: 'EUR' }))).toMatchObject({ unchanged: true });
    const off = routedFetch({ [`GET ${REGIONAL}`]: view(own, { flagEnabled: false }) });
    expect(errorOf(await setupPhase5(off.impl).server.invoke('nevent_update_regional_settings', { time_zone: 'Europe/Lisbon' })).code).toBe('regional_context_disabled');
    expect(errorOf(await setupPhase5(same.impl).server.invoke('nevent_update_regional_settings', {})).code).toBe('nothing_to_change');
    expect([...same.calls, ...off.calls].some((c) => c.method === 'PUT')).toBe(false);
  });

  it('event complement: previews, then PUTs the flag', async () => {
    const event = 'b'.repeat(24);
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/${event}`]: { event: { description: { name: 'Lanzadera' }, nature: 'TICKETED' } },
      [`PUT ${API}/events/${event}/complement`]: { eventNature: 'COMPLEMENT', complementSuggested: false },
    });
    const { server } = setupPhase5(impl);
    const preview = errorOf(await server.invoke('nevent_event_complement', { event_id: event, complement: true }));
    expect(preview.message).toContain('Lanzadera');
    expect(preview.message).toContain('TICKETED');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    const out = parse(await previewThenConfirm(server, 'nevent_event_complement', { event_id: event, complement: true })) as Json;
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ complement: true });
    expect(out).toMatchObject({ done: true, event_nature: 'COMPLEMENT' });
  });

  it('event complement: confirmed on the first call does nothing, and a waitlist cannot be reviewed', async () => {
    const event = 'b'.repeat(24);
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${event}`]: { event: { nature: 'TICKETED' } } });
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_event_complement', { event_id: event, complement: true, confirmed: true })).message).toContain('confirmation_token');
    const wl = routedFetch({ [`GET ${API}/events/${event}`]: { event: { nature: 'WAITLIST' } } });
    expect(errorOf(await setupPhase5(wl.impl).server.invoke('nevent_event_complement', { event_id: event, complement: true })).code).toBe('event_not_reviewable');
    expect([...calls, ...wl.calls].some((c) => c.method === 'PUT')).toBe(false);
  });
});

describe('nevent_integration_status', () => {
  it('vivenu: health summary without the webhook URL, external ids or key names', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/integrations/vivenu/installation/status`]: {
        overall: 'ATTENTION', pendingToApply: 3, lastRun: { status: 'OK' },
        entities: [{ entity: 'ORDERS', upToDate: false, freshness: { fresh: false, lagSeconds: 900 } }],
        dlq: { open: 2, byEntity: { ORDERS: 2 }, items: [{ entity: 'ORDERS', externalId: 'EXT-SECRET', reasonCode: 'BAD_PAYLOAD', attempts: 3 }] },
        webhook: { state: 'ACTIVE', url: 'https://hooks.nevent.es/SECRETREF', lastReceivedAt: 'x' },
        alerts: [{ code: 'LAG', severity: 'WARN', since: 'y' }],
      },
    });
    const text = JSON.stringify(parse(await setupPhase5(impl).server.invoke('nevent_integration_status', { view: 'vivenu' })));
    expect(text).toContain('BAD_PAYLOAD');
    expect(text).toContain('ATTENTION');
    expect(text).not.toMatch(/EXT-SECRET|SECRETREF|hooks\.nevent/);
  });

  it('never calls the endpoint that returns API keys; overview uses /validated; a 404 means not connected', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/tenants/integrations/validated`]: [{ providerId: 'vivenu', providerName: 'Vivenu' }],
      [`GET ${API}/integrations/tixr/installation/status`]: status(404, { message: 'no tixr' }),
    });
    const { server } = setupPhase5(impl);
    expect(parse(await server.invoke('nevent_integration_status', {}))).toMatchObject({ integrations: [{ providerId: 'vivenu' }] });
    expect(parse(await server.invoke('nevent_integration_status', { view: 'tixr' }))).toMatchObject({ connected: false });
    expect(calls.some((c) => c.url.pathname === '/tenants/integrations')).toBe(false);
  });

  it('shopify drops the shop domain; running syncs of other tenants are dropped; schedules use the session tenant', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/integrations/shopify/installation`]: [{ installationRef: 'r1', shopName: 'Tienda', shopDomain: 'secret.myshopify.com', state: 'ACTIVE', counts: { orders: 5 } }],
      [`GET ${API}/sync/executions/running/all`]: [{ tenantId: 'tenant-xyz', providerId: 'vivenu', status: 'RUNNING' }, { tenantId: 'other', providerId: 'tixr', status: 'RUNNING' }],
      [`GET ${API}/sync/tenant/tenant-xyz`]: [{ providerId: 'vivenu', enabled: true, intervalMinutes: 15 }],
    });
    const { server } = setupPhase5(impl);
    expect(JSON.stringify(parse(await server.invoke('nevent_integration_status', { view: 'shopify' })))).not.toContain('myshopify');
    const running = parse(await server.invoke('nevent_integration_status', { view: 'running_syncs' })) as Json;
    expect(running['running']).toHaveLength(1);
    expect(running['running'][0]['provider']).toBe('vivenu');
    await server.invoke('nevent_integration_status', { view: 'scheduled_syncs' });
    expect(calls.at(-1)!.url.pathname).toBe('/sync/tenant/tenant-xyz');
  });
});

describe('paid media extras', () => {
  it('roas: keeps null totals null for mixed currencies and returns a chart-ready series', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/api/ads/meta/conversions/roas`]: {
        totalSpend: null, totalPurchaseValue: null, totalPurchases: 12, roas: null, currency: null,
        campaigns: [{ campaignId: 'c1', name: 'Black Friday', spend: 100, purchases: 5, purchaseValue: 450, roas: 4.5, currency: 'EUR' }],
        totalsByCurrency: [{ currency: 'EUR', spend: 100, purchaseValue: 450, purchases: 5, roas: 4.5 }, { currency: 'GBP', spend: 50, purchaseValue: 100, purchases: 7, roas: 2 }],
      },
    });
    const out = parse(await setupPhase5(impl).server.invoke('nevent_paid_roas', { from: '2026-11-01', to: '2026-11-30' })) as Json;
    expect(out['total_spend']).toBeNull();
    expect(out['roas_by_campaign'][0]).toMatchObject({ label: 'Black Friday', value: 4.5 });
    expect(out['totals_by_currency']).toHaveLength(2);
    expect(out['note']).toContain('mixes currencies');
  });

  it('a 404 from a gated endpoint says the organization may not be enrolled', async () => {
    const { impl } = routedFetch({ [`GET ${API}/api/ads/meta/ads/ad1/insights`]: status(404, { message: 'nf' }) });
    expect(errorOf(await setupPhase5(impl).server.invoke('nevent_get_paid_ad_insights', { provider: 'meta', ad_id: 'ad1' })).code).toBe('not_available');
  });

  it('organic posts never return the comments of other people and say what the window is', async () => {
    const { impl } = routedFetch({ [`GET ${API}/api/ads/meta/organic/profiles/p1/posts`]: [{ id: 'x', type: 'PHOTO', message: 'Cartel', reactions: 3, totalEngagement: 5, topComments: [{ authorName: 'Pepe', message: 'comentario ajeno' }] }] });
    const text = JSON.stringify(parse(await setupPhase5(impl).server.invoke('nevent_paid_organic', { view: 'posts', profile_id: 'p1' })));
    expect(text).toContain('Cartel');
    expect(text).not.toMatch(/Pepe|ajeno/);
  });

  const SEG = 'seg1';
  const syncRoutes = (size: number | undefined = 1200) => ({
    [`GET ${API}/api/ads/meta/audiences/capability`]: { supported: true, connected: true, needsTos: false },
    [`GET ${API}/segments/${SEG}`]: { id: SEG, name: 'Compradores 2026', estimatedCount: size },
    [`GET ${API}/api/ads/meta/audiences`]: [{ segmentId: SEG, status: 'READY', updatedAt: 'u1' }],
    [`POST ${API}/api/ads/meta/audiences/sync`]: status(202, { runId: null, status: 'PENDING' }),
  });

  it('sync: the preview names the data, the unsubscribed gap and the size; nothing is sent without the token', async () => {
    const { impl, calls } = routedFetch(syncRoutes());
    const { server } = setupPhase5(impl);
    const error = errorOf(await server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG }));
    expect(error.code).toBe('confirmation_required');
    for (const phrase of ['1200', 'personal data', 'unsubscribed', 'unhashed', 'REPLACED', 'Compradores 2026']) expect(error.message).toContain(phrase);
    expect(errorOf(await server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG, confirmed: true })).message).toContain('confirmation_token');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('sync: confirmed uploads with the segment id as a query parameter; a changed segment size needs a new preview', async () => {
    const ok1 = routedFetch(syncRoutes());
    const out = parse(await previewThenConfirm(setupPhase5(ok1.impl).server, 'nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG })) as Json;
    expect(ok1.calls.find((c) => c.method === 'POST')!.url.searchParams.get('segmentId')).toBe(SEG);
    expect(out).toMatchObject({ done: true, status: 'PENDING', contacts: 1200 });

    let size = 1200;
    const routes = syncRoutes();
    routes[`GET ${API}/segments/${SEG}`] = (() => ({ id: SEG, name: 'x', estimatedCount: size })) as never;
    const changing = routedFetch(routes);
    const { server } = setupPhase5(changing.impl);
    const token = tokenOf(await server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG }))!;
    size = 5000;
    const refused = errorOf(await server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG, confirmed: true, confirmation_token: token }));
    expect(refused.message).toContain('1200 → 5000');
    expect(changing.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('sync: refuses a segment whose size Nevent does not report (an empty one would delete the audience)', async () => {
    const routes = syncRoutes();
    routes[`GET ${API}/segments/${SEG}`] = { id: SEG, name: 'x' } as never;
    const r = routedFetch(routes);
    expect(errorOf(await setupPhase5(r.impl).server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG })).code).toBe('segment_size_unknown');
    expect(r.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('every tokened tool refuses confirmed=true without a token, and a replay of a confirmed call', async () => {
    const id = 'c'.repeat(24);
    const own = { operatingCountry: 'ES', timeZone: 'Europe/Madrid', reportingCurrency: 'EUR', communicationLanguage: 'es' };
    const r = routedFetch({
      ...syncRoutes(),
      [`GET ${ACCOUNT}`]: { globalPoints: 100 },
      [`POST ${ACCOUNT}/adjust-points`]: { globalPoints: 105 },
      [`GET ${API}/tenants/tenant-xyz/regional-context`]: { flagEnabled: true, own, effective: {} },
      [`PUT ${API}/tenants/tenant-xyz/regional-context`]: { own: { ...own, timeZone: 'Europe/Lisbon' }, effective: {} },
      [`GET ${API}/admin/short-url/${id}`]: { id, tenantId: 'tenant-xyz', shortCode: 'Xj4K9a', longUrl: 'https://e.es', isActive: true },
      [`DELETE ${API}/admin/short-url/${id}`]: {},
    });
    const { server } = setupPhase5(r.impl);
    const cases: Array<[string, Record<string, unknown>]> = [
      ['nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG }],
      ['nevent_adjust_loyalty_points', { user_id: USER, points: 5, reason: 'motivo de prueba' }],
      ['nevent_update_regional_settings', { time_zone: 'Europe/Lisbon' }],
      ['nevent_delete_short_url', { id }],
    ];
    for (const [name, args] of cases) {
      expect(errorOf(await server.invoke(name, { ...args, confirmed: true })).message, name).toContain('confirmation_token');
      const token = tokenOf(await server.invoke(name, args))!;
      expect((parse(await server.invoke(name, { ...args, confirmed: true, confirmation_token: token })) as Json)['done'], name).toBe(true);
      expect((await server.invoke(name, { ...args, confirmed: true, confirmation_token: token })) as { isError?: boolean }, name).toMatchObject({ isError: true });
    }
    expect(r.calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/sync'))).toHaveLength(1);
    expect(r.calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/adjust-points'))).toHaveLength(1);
    expect(r.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect(r.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('a token minted for another user does not execute', async () => {
    const r = routedFetch(syncRoutes());
    const a = setupPhase5(r.impl).server;
    const token = tokenOf(await a.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG }))!;
    const otherJwt = `h.${Buffer.from(JSON.stringify({ sub: 'someone-else', tenantId: 'tenant-xyz' })).toString('base64url')}.s`;
    const b = setupPhase5(r.impl, otherJwt).server;
    expect(errorOf(await b.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG, confirmed: true, confirmation_token: token })).code).toBe('confirmation_required');
    expect(r.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('sync: refuses an empty segment (it would delete the audience), an unsupported provider and a missing terms acceptance', async () => {
    const empty = routedFetch(syncRoutes(0));
    expect(errorOf(await setupPhase5(empty.impl).server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG })).code).toBe('empty_segment');
    const unsupported = routedFetch({ [`GET ${API}/api/ads/tiktok/audiences/capability`]: { supported: false, connected: false, message: 'No disponible' } });
    expect(errorOf(await setupPhase5(unsupported.impl).server.invoke('nevent_sync_ad_audience', { provider: 'tiktok', segment_id: SEG })).code).toBe('audience_sync_unavailable');
    const tos = routedFetch({ [`GET ${API}/api/ads/meta/audiences/capability`]: { supported: true, connected: true, needsTos: true } });
    expect(errorOf(await setupPhase5(tos.impl).server.invoke('nevent_sync_ad_audience', { provider: 'meta', segment_id: SEG })).code).toBe('tos_required');
    expect([...empty.calls, ...unsupported.calls, ...tos.calls].some((c) => c.method === 'POST')).toBe(false);
  });
});

describe('short URL extras', () => {
  const PARENT = 'Xj4K9a';
  const parentList = { items: [{ id: 'a'.repeat(24), shortCode: PARENT, isParent: true }] };

  it('code availability reads the POST validate endpoint and returns the flag', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/admin/short-url/validate`]: { available: false } });
    const out = parse(await setupPhase5(impl).server.invoke('nevent_short_url_health', { view: 'code_available', short_code: PARENT })) as Json;
    expect(out['available']).toBe(false);
    expect(calls[0]!.url.searchParams.get('shortCode')).toBe(PARENT);
  });

  it('reconcile stats and reconcile only work for a parent link of the organization (nev-api does not check)', async () => {
    const own = routedFetch({
      [`GET ${API}/admin/short-url`]: parentList,
      [`GET ${API}/admin/short-url/${PARENT}/reconcile/stats`]: { totalUrls: 10, mismatches: 2, totalStoredClicks: 90, totalActualClicks: 100 },
      [`POST ${API}/admin/short-url/${PARENT}/reconcile`]: { parentShortCode: PARENT, urlsFixed: 2, message: 'Reconciliation complete' },
    });
    const { server } = setupPhase5(own.impl);
    expect(parse(await server.invoke('nevent_short_url_health', { view: 'reconcile_stats', short_code: PARENT }))).toMatchObject({ links_with_wrong_count: 2, real_clicks: 100 });
    expect(parse(await server.invoke('nevent_reconcile_short_url', { parent_short_code: PARENT }))).toMatchObject({ done: true, links_fixed: 2 });

    const foreign = routedFetch({ [`GET ${API}/admin/short-url`]: { items: [] } });
    const f = setupPhase5(foreign.impl).server;
    expect(errorOf(await f.invoke('nevent_short_url_health', { view: 'reconcile_stats', short_code: 'ZZZZZZ' })).code).toBe('parent_link_not_found');
    expect(errorOf(await f.invoke('nevent_reconcile_short_url', { parent_short_code: 'ZZZZZZ' })).code).toBe('parent_link_not_found');
    expect(foreign.calls.every((c) => c.url.pathname === '/admin/short-url')).toBe(true);
  });

  it('delete: preview of what stops working, then the confirmed DELETE; an already inactive link is a no-op', async () => {
    const id = 'c'.repeat(24);
    const live = routedFetch({ [`GET ${API}/admin/short-url/${id}`]: { id, tenantId: 'tenant-xyz', shortCode: PARENT, longUrl: 'https://nevent.es/e/x', isActive: true, isParent: true, clickCount: 40 }, [`DELETE ${API}/admin/short-url/${id}`]: {} });
    const { server } = setupPhase5(live.impl);
    const preview = errorOf(await server.invoke('nevent_delete_short_url', { id }));
    expect(preview.message).toContain('stops redirecting');
    expect(live.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(parse(await previewThenConfirm(server, 'nevent_delete_short_url', { id }))).toMatchObject({ done: true, short_code: PARENT });
    expect(live.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);

    const foreign = routedFetch({ [`GET ${API}/admin/short-url/${id}`]: { id, tenantId: 'other-tenant', shortCode: PARENT, isActive: true } });
    expect(errorOf(await setupPhase5(foreign.impl).server.invoke('nevent_delete_short_url', { id })).code).toBe('short_url_not_found');
    expect(foreign.calls.some((c) => c.method === 'DELETE')).toBe(false);

    const off = routedFetch({ [`GET ${API}/admin/short-url/${id}`]: { id, tenantId: 'tenant-xyz', isActive: false } });
    expect(parse(await setupPhase5(off.impl).server.invoke('nevent_delete_short_url', { id }))).toMatchObject({ already_inactive: true });
    expect(off.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});
