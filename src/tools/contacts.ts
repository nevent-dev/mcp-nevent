/**
 * Contact (fan) read tools (READ). Contacts are personal data: every projection is an allow-list
 * and pages are small. Results are never logged by this module; the tool-call audit log stores the
 * request params with the free-text search params (`query`, `activity_query`) redacted and e-mails
 * and phones masked (see `redactSensitiveFields` in tools/logging.ts).
 *
 *  1. nevent_search_contacts — nev-api GET /users/search (autocomplete, max 10)
 *  2. nevent_get_contact     — one contact, by view:
 *       profile        nev-api GET /users/{id}
 *       purchases      nev-api GET /users/{id}/purchases
 *       events         nev-api GET /users/{id}/events
 *       event_activity nev-api GET /users/{id}/event-activity[/rows/{rowKey}]  (proxy of nev-data-api fan-event-activity)
 *       attendance     nev-data-api GET /fan-attendance/{id}
 *       interactions   nev-data-api POST /analytics/user-interactions
 *  3. nevent_fan_stats       — nev-api GET /users/fan-stats, and GET /users/full in metric mode (ranking)
 *
 * ## Why the top-fans ranking goes through nev-api
 *
 * nev-data-api `/fans-listing-metrics/rank` is internal (consumed only by nev-api's `/users/full`),
 * so the ranking is read from `GET /users/full?sort=totalSpent|experiences`, which is what the admin
 * Fans screen uses.
 *
 * ## Preconditions
 *
 * `attendance`, `event_activity` and the top-fans ranking need the organization's contact profiles
 * to be published (503 CONTACT_PROFILES_UNPUBLISHED) and `event_activity` also its feature switch
 * (404 ACTIVITY_DISABLED). The MCP session token (`type: access_token`, ADMIN/OWNER/SUPERADMIN role
 * claim) is accepted by those routes, which check the role against the live user; every failure is
 * mapped to an explanation by `explainError`.
 *
 * @module tools/contacts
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
  capList,
} from './read-support.js';
import {
  projectInteraction,
  projectFanAttendance,
  projectFanStats,
  projectFansMetadata,
  projectMetricsAsOf,
  projectActivityOverview,
  projectActivityRowDetail,
} from './read-projections.js';
import {
  SearchContactsSchema,
  GetContactSchema,
  FanStatsSchema,
  TOP_FANS_DEFAULT_SIZE,
  type ContactView,
} from '../schemas/contacts.js';

const TOP_FANS_NOTE =
  'totalSpent is in EUR cents unless metadata.valuation says another currency; state PARTIAL means lowerBoundCents, UNKNOWN means the amount is not reliable.';

/** Max rows returned for the unbounded per-contact lists. */
const CONTACT_LIST_CAP = 50;
/** Max interaction rows returned (the backend sends up to 10,000). */
const INTERACTIONS_CAP = 100;
const DEFAULT_INTERACTIONS_DAYS = 90;
const DEFAULT_ACTIVITY_PAGE_SIZE = 25;

/**
 * Profile fields returned. Left out on purpose: fiscal id, birth date, social handles, bio and
 * headline, manual-edit audit and organization lists.
 */
const PROFILE_FIELDS = [
  'id',
  'name',
  'email',
  'phone',
  'country',
  'locality',
  'state',
  'labels',
  'membershipNumber',
  'totalPurchases',
  'totalIncome',
  'totalRevenue',
  'emailEnabled',
  'smsEnabled',
  'pushMarketingState',
  'whatsappOptedIn',
  'invalidEmail',
  'emailUnsubscribedAt',
  'emailUnsubscribeSource',
  'preferencesLastUpdated',
  'tenantId',
  'tenantName',
] as const;

const PURCHASE_FIELDS = [
  'id',
  'eventId',
  'eventName',
  'state',
  'purchasedAt',
  'currency',
  'totalPrice',
  'totalPriceUnreadable',
  'purchaseType',
  'recordNature',
  'couponCode',
  'affiliateCode',
  'campaignId',
  'providerId',
  'providerPurchaseId',
] as const;

const TOP_FAN_FIELDS = ['id', 'name', 'email', 'country', 'estimatedCountry', 'state', 'experiences', 'totalSpent'] as const;

/** Params only some views accept. */
const VIEW_PARAMS: Record<ContactView, readonly string[]> = {
  profile: [],
  purchases: [],
  events: [],
  event_activity: ['activity_query', 'kind', 'year', 'row_key', 'snapshot_token', 'page', 'page_size'],
  attendance: [],
  interactions: ['since_days'],
};

const VIEW_PARAM_NAMES = [
  'since_days',
  'activity_query',
  'kind',
  'year',
  'row_key',
  'snapshot_token',
  'page',
  'page_size',
] as const;

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/** Contact record → allow-listed fields, capped custom fields and a count of the events. */
export function projectContactProfile(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const out = pick(record, PROFILE_FIELDS);
  out['customFields'] = capList(asArray(record['customFields']), 50, (f) =>
    pick(f, ['propertyDefinitionId', 'rawValue'])
  );
  out['eventsCount'] = asArray(record['events']).length;
  return out;
}

function projectContactPurchase(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const out = pick(record, PURCHASE_FIELDS);
  out['ticketCount'] = asArray(record['tickets']).length;
  out['productCount'] = asArray(record['products']).length;
  return out;
}

function projectContactEvent(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const description = asRecord(record['description']);
  const venue = asRecord(record['venue']);
  return {
    id: record['id'],
    name: description['name'],
    url: record['url'],
    startDate: venue['startDate'],
    endDate: venue['endDate'],
    location: asRecord(venue['location'])['name'],
  };
}

/** Name of an interaction's type, whatever the backend calls the field. */
function interactionType(row: unknown): string {
  const record = asRecord(row);
  for (const key of ['eventType', 'event_type', 'type']) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// View readers
// ---------------------------------------------------------------------------

async function readActivity(
  api: ReadApi,
  userId: string,
  params: {
    activity_query?: string | undefined;
    kind?: string | undefined;
    year?: string | undefined;
    row_key?: string | undefined;
    snapshot_token?: string | undefined;
    page?: number | undefined;
    page_size?: number | undefined;
  }
): Promise<unknown> {
  const base = `/users/${userId}/event-activity`;
  const paging: ReadParams = {
    page: params.page ?? 0,
    size: params.page_size ?? DEFAULT_ACTIVITY_PAGE_SIZE,
  };
  if (params.row_key !== undefined) {
    if (params.snapshot_token === undefined) {
      throw new MissingParam('snapshot_token', 'row_key needs snapshot_token: the snapshotToken of the overview response.');
    }
    if (params.activity_query !== undefined || params.kind !== undefined || params.year !== undefined) {
      throw new MissingParam('row_key', 'activity_query, kind and year filter the overview; they do not apply with row_key.');
    }
    return projectActivityRowDetail(
      await api.nevApi(`${base}/rows/${encodeURIComponent(params.row_key)}`, {
        ...paging,
        snapshotToken: params.snapshot_token,
      })
    );
  }
  if (params.snapshot_token !== undefined) {
    throw new MissingParam('snapshot_token', 'snapshot_token only applies together with row_key.');
  }
  const query: ReadParams = { ...paging };
  if (params.activity_query !== undefined) query['q'] = params.activity_query;
  if (params.kind !== undefined) query['kind'] = params.kind;
  if (params.year !== undefined) query['year'] = params.year;
  return projectActivityOverview(await api.nevApi(base, query));
}

/** A parameter combination the view cannot honour; surfaced as `invalid_request`. */
class MissingParam extends Error {
  constructor(
    readonly param: string,
    message: string
  ) {
    super(message);
  }
}

async function readInteractions(api: ReadApi, userId: string, sinceDays: number): Promise<Record<string, unknown>> {
  const rows = asArray(await api.dataApiPost('/analytics/user-interactions', { userId, sinceDays }));
  const byType: Record<string, number> = {};
  for (const row of rows) {
    const type = interactionType(row);
    byType[type] = (byType[type] ?? 0) + 1;
  }
  return {
    since_days: sinceDays,
    total: rows.length,
    by_type: byType,
    // Newest first, as the backend returns them. Only the newest are listed, without the recipient's address.
    interactions: rows.slice(0, INTERACTIONS_CAP).map(projectInteraction),
    truncated: rows.length > INTERACTIONS_CAP,
  };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register the 3 contact read tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source and nev-data-api calls).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerContactTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_search_contacts
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_search_contacts',
    'Find contacts (fans) of the active tenant by name, surname, email or phone (partial text works; at least 2 characters). Returns at most 10 matches ordered by relevance: { contacts: [{ id, name, surname1, fullName, email, phone }], count }. Use it to get the user_id that nevent_get_contact needs (profile, purchases, events, attendance, interactions). It does not page: if the right person is not in the 10, make the query more specific (full email is exact). To list or filter whole audiences use segments (nevent_segment_execute). Rows are personal data: do not repeat them beyond what the user asked. Scoped to the active tenant by the session JWT. Also known as: buscar fan, contacto, cliente, asistente (Audiencia > Fans).',
    SearchContactsSchema,
    { title: 'Search contacts', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_search_contacts');
      if (denied) return err(denied);

      try {
        const raw = await api.nevApi('/users/search', { criteria: params.query });
        const contacts = asArray(raw).map((c) => pick(c, ['id', 'name', 'surname1', 'fullName', 'email', 'phone']));
        return ok({ contacts, count: contacts.length });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_get_contact
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_get_contact',
    'Read ONE contact (fan) in depth, by view (get user_id from nevent_search_contacts). profile (default): name, email, phone, country, labels, consents (email / SMS / push / WhatsApp, unsubscribes), custom fields and purchase totals; fiscal id, birth date and social handles are never returned. purchases: the contact\'s purchases, newest first (id, event, state, date, total in minor units, tickets), capped at 50. events: events the contact bought tickets for, capped at 50. event_activity: the contact\'s whole history grouped by edition / event with figures (filter with activity_query, kind, year; open one row with row_key + snapshot_token from the overview); needs the event-activity feature and published contact profiles. attendance: events with ticket, checked in, no-show, upcoming (needs published contact profiles). interactions: email / push / SMS timeline (opens, clicks, bounces) of the last since_days (default 90): totals by type plus the newest 100. Everything is scoped to the active tenant by the session JWT; a contact of another organization answers not found. Contacts are personal data: share only what the user asked. Requires the Admin or Owner role. Also known as: ficha del fan, contacto, cliente (Audiencia > Fans): compras, eventos, actividad en eventos, asistencia, interacciones de marketing.',
    GetContactSchema,
    { title: 'Get contact', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_get_contact');
      if (denied) return err(denied);

      const view: ContactView = params.view ?? 'profile';
      const rejected = rejectInapplicableParams(params as Record<string, unknown>, view, VIEW_PARAMS, VIEW_PARAM_NAMES);
      if (rejected) return err(rejected);

      const id = encodeURIComponent(params.user_id);
      try {
        let data: unknown;
        switch (view) {
          case 'profile':
            data = projectContactProfile(await api.nevApi(`/users/${id}`));
            break;
          case 'purchases':
            data = capList(asArray(await api.nevApi(`/users/${id}/purchases`)), CONTACT_LIST_CAP, projectContactPurchase);
            break;
          case 'events':
            data = capList(asArray(await api.nevApi(`/users/${id}/events`)), CONTACT_LIST_CAP, projectContactEvent);
            break;
          case 'event_activity':
            data = await readActivity(api, id, params);
            break;
          case 'attendance':
            data = projectFanAttendance(await api.dataApi(`/fan-attendance/${id}`));
            break;
          case 'interactions':
            data = await readInteractions(api, params.user_id, params.since_days ?? DEFAULT_INTERACTIONS_DAYS);
            break;
        }
        return ok({ view, user_id: params.user_id, data });
      } catch (caught) {
        if (caught instanceof MissingParam) {
          return err(invalidRequest(caught.message, 'invalid_params', caught.param));
        }
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_fan_stats
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_fan_stats',
    'Fan base figures of the active tenant and its sub-organizations. overview (default): total fans (people, not records), new fans in the last 30 days against the previous 30 (with % change) and the monthly sign-ups of the last 12 months. top_fans: the ranking of fans by total spend (rank_by=total_spent, EUR cents from the warehouse snapshot, with state KNOWN / PARTIAL / UNKNOWN when some amounts are not reliable) or by number of events (rank_by=experiences), with optional min / max spend and events; returns names and emails, page_size up to 25, and the metricsAsOf snapshot date; needs the contact profiles to be published. For a cohort count use nevent_segment_preview; for revenue use nevent_analytics_query. Requires the Admin or Owner role. Also known as: fans totales, nuevos fans, top fans, mejores clientes (Audiencia > Fans, Inicio).',
    FanStatsSchema,
    { title: 'Fan stats', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_fan_stats');
      if (denied) return err(denied);

      const view = params.view ?? 'overview';
      if (view === 'overview') {
        const stray = (
          ['rank_by', 'order', 'min_spent_cents', 'max_spent_cents', 'min_experiences', 'max_experiences', 'page', 'page_size'] as const
        ).find((name) => params[name] !== undefined);
        if (stray !== undefined) {
          return err(invalidRequest(`"${stray}" only applies to view "top_fans".`, 'param_not_applicable', stray));
        }
      }
      if (
        params.min_spent_cents !== undefined &&
        params.max_spent_cents !== undefined &&
        params.min_spent_cents > params.max_spent_cents
      ) {
        return err(invalidRequest('min_spent_cents must not exceed max_spent_cents.', 'invalid_range', 'min_spent_cents'));
      }
      if (
        params.min_experiences !== undefined &&
        params.max_experiences !== undefined &&
        params.min_experiences > params.max_experiences
      ) {
        return err(invalidRequest('min_experiences must not exceed max_experiences.', 'invalid_range', 'min_experiences'));
      }

      try {
        if (view === 'overview') {
          return ok({ view, data: projectFanStats(await api.nevApi('/users/fan-stats')) });
        }

        const size = params.page_size ?? TOP_FANS_DEFAULT_SIZE;
        const query: ReadParams = {
          page: params.page ?? 0,
          size,
          // Metric mode of the Fans listing: sort by the warehouse figure; order < 0 is descending.
          sort: (params.rank_by ?? 'total_spent') === 'experiences' ? 'experiences' : 'totalSpent',
          order: (params.order ?? 'desc') === 'desc' ? -1 : 1,
        };
        if (params.min_spent_cents !== undefined) query['minSpentCents'] = params.min_spent_cents;
        if (params.max_spent_cents !== undefined) query['maxSpentCents'] = params.max_spent_cents;
        if (params.min_experiences !== undefined) query['minExperiences'] = params.min_experiences;
        if (params.max_experiences !== undefined) query['maxExperiences'] = params.max_experiences;

        const raw = await api.nevApi('/users/full', query);
        const paged = asRecord(raw);
        return ok({
          view,
          data: {
            fans: asArray(raw).map((f) => pick(f, TOP_FAN_FIELDS)),
            page: typeof paged['number'] === 'number' ? paged['number'] : (params.page ?? 0),
            page_size: size,
            totalElements: paged['totalElements'],
            totalPages: paged['totalPages'],
            metricsAsOf: projectMetricsAsOf(paged['metricsAsOf']),
            metadata: projectFansMetadata(paged['metadata']),
            note: TOP_FANS_NOTE,
          },
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
