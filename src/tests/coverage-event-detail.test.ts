/**
 * nevent_get_event — one test group per view: backend path and params, projection,
 * view/param validation and precondition error mapping.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { getToolOperationType } from '../config/operation-mode.js';
import {
  API,
  DATA,
  EVENT_ID,
  routedFetch,
  setupCoverage,
  parse,
  errorOf,
  status,
  dataEnvelope,
} from './helpers/coverage-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const TOOL = 'nevent_get_event';

type Json = Record<string, any>;

describe('nevent_get_event: registration', () => {
  it('is READ, read-only annotated and carries "Also known as"', () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    expect(getToolOperationType(TOOL)).toBe('READ');
    expect(server.annotations[TOOL]).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(server.descriptions[TOOL]).toMatch(/Also known as/);
  });
});

describe('nevent_get_event: details', () => {
  it('projects the event and never returns the passphrase or the ticket tree', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/${EVENT_ID}`]: {
        isFuture: true,
        eventNature: 'TICKETED',
        event: {
          id: EVENT_ID,
          tenant: 't1',
          state: 'PUBLISHED',
          active: true,
          url: 'https://x/e',
          description: { name: 'Festival', description: 'x'.repeat(5000), passphrase: 'SECRET-WORD', performer: 'DJ' },
          venue: { startDate: '2026-07-01T20:00:00Z', location: { name: 'Arena' }, timezone: 'Europe/Madrid' },
          tickets: [{ id: 'a' }, { id: 'b' }],
          experiences: [{ id: 'x' }],
          content: [{ id: 'big' }],
        },
      },
    });
    const { server } = setupCoverage(impl);
    const result = await server.invoke(TOOL, { event_id: EVENT_ID });
    const data = parse(result)['data'] as Json;
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.headers['Authorization']).toBe('Bearer test-jwt');
    expect(data.name).toBe('Festival');
    expect(data.nature).toBe('TICKETED');
    expect(data.counts).toMatchObject({ ticketTypes: 2, experiences: 1 });
    expect(data.venue.location).toEqual({ name: 'Arena' });
    expect((data.description as string).length).toBeLessThan(1600);
    expect(JSON.stringify(data)).not.toContain('SECRET-WORD');
    expect(JSON.stringify(data)).not.toContain('big');
  });
});

describe('nevent_get_event: tickets and availability', () => {
  it('lists ticket types from /tickets/types with the allow-listed fields', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/${EVENT_ID}/tickets/types`]: [
        { id: 't1', name: 'General', regularPrice: 2500, ticketsNumber: 100, ticketsSold: 40, description: 'd', createdBy: 'someone' },
      ],
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'tickets' }))['data'] as Json;
    expect(calls[0]!.url.pathname).toBe(`/events/${EVENT_ID}/tickets/types`);
    expect(data.total).toBe(1);
    expect(data.items[0]).toEqual({ id: 't1', name: 'General', regularPrice: 2500, ticketsNumber: 100, ticketsSold: 40, description: 'd' });
  });

  it('reads availability', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/${EVENT_ID}/availability`]: [{ id: 't1', available: 12, lowStock: true, internal: 'x' }],
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'availability' }))['data'] as Json;
    expect(calls[0]!.url.pathname).toBe(`/events/${EVENT_ID}/availability`);
    expect(data.items[0]).toEqual({ id: 't1', available: 12, lowStock: true });
  });
});

describe('nevent_get_event: nev-data-api views', () => {
  it('attendance calls nev-data-api and unwraps the envelope', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/events/${EVENT_ID}/attendance`]: dataEnvelope({ eventId: EVENT_ID, soldTickets: 100, checkedInTickets: 80 }),
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'attendance' }))['data'];
    expect(calls[0]!.url.origin).toBe(DATA);
    expect(data).toEqual({ eventId: EVENT_ID, soldTickets: 100, checkedInTickets: 80 });
  });

  it('abandoned_carts calls /events/{id}/carts', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${DATA}/events/${EVENT_ID}/carts`]: dataEnvelope({ abandoned: 3 }),
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'abandoned_carts' }))['data'];
    expect(calls[0]!.url.pathname).toBe(`/events/${EVENT_ID}/carts`);
    expect(data).toEqual({ abandoned: 3 });
  });

  it.each(['attendance', 'abandoned_carts'])(
    '%s maps CONTACT_PROFILES_UNPUBLISHED (503) to an explanation and keeps the backend code',
    async (view) => {
      const unpublished = status(503, { success: false, error: { code: 'CONTACT_PROFILES_UNPUBLISHED', message: 'unpublished' } });
      const { impl } = routedFetch({
        [`GET ${DATA}/events/${EVENT_ID}/attendance`]: unpublished,
        [`GET ${DATA}/events/${EVENT_ID}/carts`]: unpublished,
      });
      const { server } = setupCoverage(impl);
      const error = errorOf(await server.invoke(TOOL, { event_id: EVENT_ID, view }));
      expect(error.code).toBe('CONTACT_PROFILES_UNPUBLISHED');
      expect(error.message).toMatch(/published/);
      expect(error.message).toMatch(/Do not retry/);
    }
  );
});

describe('nevent_get_event: ratings', () => {
  it('reads stats and a page of ratings, dropping the rater email', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/events/admin/events/${EVENT_ID}/ratings/stats`]: { totalRatings: 10, averageRating: 4.2 },
      [`GET ${API}/events/admin/events/${EVENT_ID}/ratings`]: {
        content: [{ rating: 5, userName: 'Ana', userEmail: 'ana@x.com', ticketTypeName: 'VIP', ratedAt: '2026-01-01T00:00:00' }],
        number: 1,
        totalElements: 11,
        totalPages: 2,
      },
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'ratings', page: 1, page_size: 10 }))['data'] as Json;
    const list = calls.find((c) => c.url.pathname.endsWith('/ratings'))!;
    expect(list.url.searchParams.get('page')).toBe('1');
    expect(list.url.searchParams.get('size')).toBe('10');
    expect(data.stats).toEqual({ totalRatings: 10, averageRating: 4.2 });
    expect(data.ratings.items[0]).toEqual({ rating: 5, userName: 'Ana', ticketTypeName: 'VIP', ratedAt: '2026-01-01T00:00:00' });
    expect(JSON.stringify(data)).not.toContain('ana@x.com');
  });
});

describe('nevent_get_event: lineup', () => {
  it('returns the lineup and the music profile', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/admin/events/${EVENT_ID}/lineup`]: { eventId: EVENT_ID, sessions: [{ id: 's1' }] },
      [`GET ${API}/events/${EVENT_ID}/music-profile`]: { performers: [{ performerId: 'p1' }], genres: [{ macro: 'house' }], genreTags: ['deep'] },
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'lineup' }))['data'] as Json;
    expect(data.lineup.sessions).toHaveLength(1);
    expect(data.music_profile.genres).toEqual([{ macro: 'house' }]);
  });

  it('still returns the lineup when the music profile fails', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/admin/events/${EVENT_ID}/lineup`]: { sessions: [] },
      [`GET ${API}/events/${EVENT_ID}/music-profile`]: status(500, { message: 'boom' }),
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'lineup' }))['data'] as Json;
    expect(data.music_profile).toBeNull();
    expect(data.music_profile_unavailable).toBe(true);
  });
});

describe('nevent_get_event: GA4 traffic and campaign performance', () => {
  it('passes from/to to the GA4 traffic endpoint', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/api/web-analytics/ga4/events/${EVENT_ID}/traffic`]: {
        status: 'OK',
        pageSessions: { status: 'OK', sessions: 120 },
      },
    });
    const { server } = setupCoverage(impl);
    const data = parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'web_traffic', from: '2026-06-01', to: '2026-06-30' }))['data'];
    expect(calls[0]!.url.searchParams.get('from')).toBe('2026-06-01');
    expect(calls[0]!.url.searchParams.get('to')).toBe('2026-06-30');
    expect(data).toMatchObject({ status: 'OK', pageSessions: { status: 'OK', sessions: 120 } });
  });

  it('reads campaign performance and relays a 409 from an unusable GA4 connection as an error', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/api/campaign-event-links/events/${EVENT_ID}/performance`]: { campaigns: [] },
    });
    const { server } = setupCoverage(impl);
    parse(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'campaign_performance' }));
    expect(calls[0]!.url.pathname).toBe(`/api/campaign-event-links/events/${EVENT_ID}/performance`);

    const conflict = routedFetch({
      [`GET ${API}/api/web-analytics/ga4/events/${EVENT_ID}/traffic`]: status(409, { message: 'GA4 not connected', code: 'GA4_NOT_CONNECTED' }),
    });
    const { server: s2 } = setupCoverage(conflict.impl);
    const error = errorOf(await s2.invoke(TOOL, { event_id: EVENT_ID, view: 'web_traffic' }));
    expect(error.code).toBe('GA4_NOT_CONNECTED');
  });
});

describe('nevent_get_event: validation and errors', () => {
  it('rejects params the view does not use', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    const e1 = errorOf(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'tickets', from: '2026-01-01' }));
    expect(e1.code).toBe('param_not_applicable');
    expect(e1.param).toBe('from');
    const e2 = errorOf(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'web_traffic', page: 1 }));
    expect(e2.param).toBe('page');
    expect(impl).not.toHaveBeenCalled();
  });

  it('rejects an inverted date range', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl);
    const error = errorOf(await server.invoke(TOOL, { event_id: EVENT_ID, view: 'web_traffic', from: '2026-07-01', to: '2026-06-01' }));
    expect(error.code).toBe('invalid_range');
  });

  it('maps 404 to not_found and 403 to forbidden with guidance', async () => {
    const nf = routedFetch({});
    const { server } = setupCoverage(nf.impl);
    expect(errorOf(await server.invoke(TOOL, { event_id: EVENT_ID })).type).toBe('not_found');

    const fb = routedFetch({ [`GET ${API}/events/${EVENT_ID}/tickets/types`]: status(403, { message: 'no' }) });
    const { server: s2 } = setupCoverage(fb.impl);
    const error = errorOf(await s2.invoke(TOOL, { event_id: EVENT_ID, view: 'tickets' }));
    expect(error.code).toBe('forbidden');
    expect(error.message).toMatch(/\[Nevent permissions\]/);
  });

  it('returns missing_token without calling the API when the session has no JWT', async () => {
    const { impl } = routedFetch({});
    const { server } = setupCoverage(impl, '');
    const error = errorOf(await server.invoke(TOOL, { event_id: EVENT_ID }));
    expect(error.code).toBe('missing_token');
    expect(impl).not.toHaveBeenCalled();
  });
});
