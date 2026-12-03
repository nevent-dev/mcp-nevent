/**
 * nevent_get_event — one tool, nine views of ONE event (READ).
 *
 * | view                 | backend                                                             |
 * |----------------------|---------------------------------------------------------------------|
 * | details              | nev-api  GET /events/{id}                                           |
 * | tickets              | nev-api  GET /events/{id}/tickets/types                             |
 * | availability         | nev-api  GET /events/{id}/availability                              |
 * | attendance           | nev-data-api GET /events/{id}/attendance                            |
 * | abandoned_carts      | nev-data-api GET /events/{id}/carts                                 |
 * | ratings              | nev-api  GET /events/admin/events/{id}/ratings[/stats]              |
 * | lineup               | nev-api  GET /admin/events/{id}/lineup, /events/{id}/music-profile  |
 * | web_traffic          | nev-api  GET /api/web-analytics/ga4/events/{id}/traffic             |
 * | campaign_performance | nev-api  GET /api/campaign-event-links/events/{id}/performance      |
 *
 * ## Preconditions
 *
 * `attendance` and `abandoned_carts` read the analytics warehouse through the contact
 * profiles: they answer 503 CONTACT_PROFILES_UNPUBLISHED until the organization's profiles are
 * published. The session token (`type: access_token`, same HS256 secret) is accepted by
 * nev-data-api for both routes; the failure is mapped to an explanation by `explainError`.
 *
 * ## Projection
 *
 * `GET /events/{id}` returns the whole event document (zones, tickets, experiences, sponsors,
 * content, an event passphrase). Only an allow-list of fields is returned, and never the passphrase.
 *
 * @module tools/event-detail
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import {
  READ_ONLY_ANNOTATIONS,
  explainError,
  rejectInapplicableParams,
  invalidRequest,
  asRecord,
  asArray,
  pick,
  clip,
  capList,
} from './read-support.js';
import {
  projectEventAttendance,
  projectAbandonedCarts,
  projectRatingStats,
  projectRating,
  projectLineup,
  projectMusicProfile,
  projectWebTraffic,
  projectCampaignPerformance,
} from './read-projections.js';
import { GetEventSchema, type EventView } from '../schemas/events.js';

/** Params that only some views accept; any other view rejects them. */
const VIEW_PARAMS: Record<EventView, readonly string[]> = {
  details: [],
  tickets: [],
  availability: [],
  attendance: [],
  abandoned_carts: [],
  ratings: ['page', 'page_size'],
  lineup: [],
  web_traffic: ['from', 'to'],
  campaign_performance: ['from', 'to'],
};

const VIEW_PARAM_NAMES = ['from', 'to', 'page', 'page_size'] as const;

const MAX_TICKET_TYPES = 100;

const TICKET_TYPE_FIELDS = [
  'id',
  'name',
  'regularPrice',
  'displayPrice',
  'ticketsNumber',
  'ticketsSold',
  'discount',
  'sellDate',
  'sellEndDate',
  'fanSellDate',
  'validityStartDate',
  'validityEndDate',
  'sessionStartDate',
  'sessionEndDate',
  'lowStockThreshold',
  'externalSale',
  'deletedAt',
] as const;

const AVAILABILITY_FIELDS = ['id', 'available', 'sellDate', 'sellEndDate', 'fanSellDate', 'lowStock', 'externalSale'] as const;

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/**
 * Event document → the fields worth reading. Never includes `description.passphrase`,
 * the ticket / experience / sponsor trees, content or provider payload hashes.
 */
export function projectEventDetails(raw: unknown): Record<string, unknown> {
  const root = asRecord(raw);
  const event = asRecord(root['event'] ?? raw);
  const description = asRecord(event['description']);
  const venue = asRecord(event['venue']);
  return {
    id: event['id'],
    tenant: event['tenant'],
    name: description['name'],
    state: event['state'],
    nature: root['eventNature'] ?? event['nature'],
    active: event['active'],
    hidden: event['hidden'],
    url: event['url'],
    isFuture: root['isFuture'],
    description: clip(description['description'], 1500),
    performer: description['performer'],
    labels: description['labels'],
    venue: pick(venue, ['location', 'startDate', 'endDate', 'timezone', 'zoneName', 'openingTime', 'presaleStartDate']),
    minAge: event['minAge'],
    // Support-assistant content (nevent_update_event_assistant_content replaces the FAQs as a whole: read them first).
    accessRules: clip(event['accessRules'], 1500),
    faqs: capList(asArray(event['faqs']), 30, (f) => ({
      question: clip(asRecord(f)['question'], 300),
      answer: clip(asRecord(f)['answer'], 1500),
    })),
    publicRegistrationEnabled: event['publicRegistrationEnabled'],
    counts: {
      ticketTypes: asArray(event['tickets']).length,
      experiences: asArray(event['experiences']).length,
      sponsors: asArray(event['sponsors']).length,
      sessions: asArray(event['agenda']).length,
    },
    complementSuggested: root['complementSuggested'],
    createdAt: event['createdAt'],
    modifiedAt: event['modifiedAt'],
  };
}

function projectTicketType(raw: unknown): Record<string, unknown> {
  const out = pick(raw, TICKET_TYPE_FIELDS);
  const description = asRecord(raw)['description'];
  if (description !== undefined) out['description'] = clip(description, 300);
  return out;
}

// ---------------------------------------------------------------------------
// View readers
// ---------------------------------------------------------------------------

async function readRatings(
  api: ReadApi,
  eventId: string,
  page: number,
  size: number
): Promise<Record<string, unknown>> {
  const base = `/events/admin/events/${encodeURIComponent(eventId)}/ratings`;
  const [stats, ratings] = await Promise.all([
    api.nevApi(`${base}/stats`),
    api.nevApi(base, { page, size }),
  ]);
  const paged = asRecord(ratings);
  return {
    stats: projectRatingStats(stats),
    ratings: {
      items: asArray(ratings).map(projectRating),
      page: typeof paged['number'] === 'number' ? paged['number'] : page,
      page_size: size,
      totalElements: paged['totalElements'],
      totalPages: paged['totalPages'],
    },
  };
}

async function readLineup(api: ReadApi, eventId: string): Promise<Record<string, unknown>> {
  const [lineup, music] = await Promise.allSettled([
    api.nevApi(`/admin/events/${eventId}/lineup`),
    api.nevApi(`/events/${eventId}/music-profile`),
  ]);
  // The lineup is the point of the view; the music profile is a complement and may be absent.
  if (lineup.status === 'rejected') throw lineup.reason;
  return {
    lineup: projectLineup(lineup.value),
    music_profile: music.status === 'fulfilled' ? projectMusicProfile(music.value) : null,
    ...(music.status === 'rejected' ? { music_profile_unavailable: true } : {}),
  };
}

async function readView(
  api: ReadApi,
  eventId: string,
  view: EventView,
  params: { from?: string | undefined; to?: string | undefined; page?: number | undefined; page_size?: number | undefined }
): Promise<unknown> {
  const id = encodeURIComponent(eventId);
  const range: ReadParams = {};
  if (params.from !== undefined) range['from'] = params.from;
  if (params.to !== undefined) range['to'] = params.to;

  switch (view) {
    case 'details':
      return projectEventDetails(await api.nevApi(`/events/${id}`));
    case 'tickets':
      return capList(asArray(await api.nevApi(`/events/${id}/tickets/types`)), MAX_TICKET_TYPES, projectTicketType);
    case 'availability':
      return capList(
        asArray(await api.nevApi(`/events/${id}/availability`)),
        MAX_TICKET_TYPES,
        (a) => pick(a, AVAILABILITY_FIELDS)
      );
    case 'attendance':
      return projectEventAttendance(await api.dataApi(`/events/${id}/attendance`));
    case 'abandoned_carts':
      return projectAbandonedCarts(await api.dataApi(`/events/${id}/carts`));
    case 'ratings':
      return readRatings(api, eventId, params.page ?? 0, params.page_size ?? 20);
    case 'lineup':
      return readLineup(api, id);
    case 'web_traffic':
      return projectWebTraffic(await api.nevApi(`/api/web-analytics/ga4/events/${id}/traffic`, range));
    case 'campaign_performance':
      return projectCampaignPerformance(await api.nevApi(`/api/campaign-event-links/events/${id}/performance`, range));
  }
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register `nevent_get_event`.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token and nev-data-api calls).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerEventDetailTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_get_event',
    'Read ONE event in depth, by view (get the event_id from nevent_list_events). details (default): name, state, dates, venue, URL, description, counts. tickets: ticket types with price, quantity and sold (prices in minor units, as stored). availability: tickets still on sale per ticket type. attendance: tickets issued, checked in, holders and no-shows (needs the contact profiles of the organization to be published). abandoned_carts: abandoned and recovered carts and their value (same precondition). ratings: attendee ratings with average and distribution. lineup: sessions and performers plus the music profile (artists, genres). web_traffic: Google Analytics 4 traffic of the event pages (needs GA4 connected; from / to, default last 28 days). campaign_performance: results of the paid campaigns linked to the event (from / to). For where the sales come from use nevent_event_sales_provenance; for the individual sales use nevent_list_sales with event_id. Scoped to the active tenant by the session JWT. Also known as: evento, experiencia (Contenido > Experiencias): Entradas, Asistentes, Lineup, Perfil musical, Analytics del evento, carritos abandonados, valoraciones.',
    GetEventSchema,
    { title: 'Get event', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_get_event');
      if (denied) return err(denied);

      const view: EventView = params.view ?? 'details';
      const rejected = rejectInapplicableParams(params as Record<string, unknown>, view, VIEW_PARAMS, VIEW_PARAM_NAMES);
      if (rejected) return err(rejected);

      if (params.from !== undefined && params.to !== undefined && params.from > params.to) {
        return err(invalidRequest('from must not be after to.', 'invalid_range', 'from'));
      }

      try {
        const data = await readView(api, params.event_id, view, params);
        return ok({ view, event_id: params.event_id, data });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
