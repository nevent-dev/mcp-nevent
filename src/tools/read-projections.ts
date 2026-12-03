/**
 * Allow-list projections for the backend views the coverage tools used to pass through
 * untouched (fan attendance, event attendance, abandoned carts, ratings statistics, lineup, web
 * traffic, campaign performance, fan stats, per-contact event activity, custom-field samples,
 * interaction timelines).
 *
 * Why: a view that forwards the backend document as is also forwards every field the backend adds
 * later (an e-mail of the person who published something, an internal id, a free-text note). Each
 * function here names the fields it returns, caps every list and clips every free text, so a new
 * backend field never reaches the model until someone adds it here on purpose. The field names
 * mirror the backend DTOs (nev-api / nev-data-api, branch `development`).
 *
 * All functions are total: whatever they get (null, a string, an array) they return an object or
 * `null`, never throw.
 *
 * @module tools/read-projections
 */

import { asRecord, asArray, pick, clip } from './read-support.js';

/** Clip applied to short labels (names, titles). */
const LABEL_CLIP = 200;
/** Clip applied to free-text notes. */
const NOTE_CLIP = 300;
/** Default cap of the nested lists. */
const LIST_CAP = 50;

/** Project `value` with `project` when it is an object, keep `null`, drop anything else. */
function sub(value: unknown, project: (record: Record<string, unknown>) => unknown): unknown {
  if (value === null) return null;
  if (value === undefined || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return project(value as Record<string, unknown>);
}

/** A numeric-valued record (`{1: 5, 2: 10}`) limited to `max` entries; non-numbers are dropped. `undefined` when absent. */
function numberMap(value: unknown, max = 20): Record<string, number> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, item] of Object.entries(asRecord(value)).slice(0, max)) {
    if (typeof item === 'number') out[key] = item;
  }
  return out;
}

/** A list of strings, each clipped, capped to `max`. Non-strings are dropped. `undefined` when absent. */
function stringList(value: unknown, max: number, clipTo: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((s): s is string => typeof s === 'string')
    .slice(0, max)
    .map((s) => clip(s, clipTo) as string);
}

/**
 * A list of projected records, cut to `max`. It stays a plain array (the shape the backend uses), so
 * consumers of the tool see no change; the caps are far above what a real event or campaign holds.
 */
function list(value: unknown, max: number, project: (item: Record<string, unknown>) => unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .slice(0, max)
    .map((item) => project(asRecord(item)));
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

/** Fields of one interaction row. `recipientEmail` is dropped: the contact is already identified by the call. */
const INTERACTION_FIELDS = ['date', 'channel', 'campaignId', 'campaignName', 'eventType', 'messageId'] as const;

/** One row of the contact's marketing interaction timeline, without the recipient address. */
export function projectInteraction(raw: unknown): Record<string, unknown> {
  const out = pick(raw, INTERACTION_FIELDS);
  if (out['campaignName'] !== undefined) out['campaignName'] = clip(out['campaignName'], LABEL_CLIP);
  return out;
}

/** `GET /fan-attendance/{id}` (nev-data-api `FanAttendance`). */
export function projectFanAttendance(raw: unknown): Record<string, unknown> {
  return pick(raw, ['userId', 'eventsWithTicket', 'eventsCheckedIn', 'eventsNoShow', 'eventsUnknown', 'eventsUpcoming', 'builtAt']);
}

/** `GET /users/fan-stats` (nev-api `FanStats`). */
export function projectFanStats(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, ['totalFans', 'timeZone']),
    newFans30d: sub(record['newFans30d'], (c) => pick(c, ['current', 'previous', 'changePercent'])),
    monthlyNewFans: list(record['monthlyNewFans'], 24, (m) => pick(m, ['month', 'count'])),
  };
}

/** `metadata` of the fans ranking: only the valuation that was applied to the amounts. */
export function projectFansMetadata(raw: unknown): unknown {
  return sub(raw, (m) => ({
    valuation: sub(m['valuation'], (v) => pick(v, ['currency', 'scale', 'contextVersion', 'converted'])),
  }));
}

/** `metricsAsOf` of the fans ranking. */
export function projectMetricsAsOf(raw: unknown): unknown {
  if (typeof raw === 'string') return clip(raw, 40);
  return sub(raw, (m) => pick(m, ['totalSpent', 'experiences', 'computedAt']));
}

// -- event activity (fan-event-activity-v1) ----------------------------------

function projectMeasure(raw: unknown): unknown {
  return sub(raw, (m) => pick(m, ['knownValue', 'unknownCount', 'status']));
}

function projectMoney(raw: unknown): unknown {
  return sub(raw, (m) => ({
    ...pick(m, ['knownValue', 'unknownCount', 'status', 'currency', 'basis']),
    valueBases: stringList(m['valueBases'], 10, 40),
  }));
}

const ACTIVITY_MEASURES = ['purchasedTickets', 'invitations', 'registrations', 'complementUnits'] as const;
const ACTIVITY_MONEY = ['ticketValue', 'complementValue', 'ticketingRegistered', 'cashlessConsumed', 'registered'] as const;

function projectActivityMetrics(raw: unknown): unknown {
  return sub(raw, (metrics) => {
    const out: Record<string, unknown> = {};
    for (const key of ACTIVITY_MEASURES) out[key] = projectMeasure(metrics[key]);
    for (const key of ACTIVITY_MONEY) out[key] = projectMoney(metrics[key]);
    return out;
  });
}

function projectActivityCoverage(raw: unknown): unknown {
  return sub(raw, (c) => ({ status: c['status'], reasons: stringList(c['reasons'], 10, 80) }));
}

function projectActivityCapabilities(raw: unknown): unknown {
  return sub(raw, (c) => pick(c, ['cashless', 'marketing', 'manageEdition']));
}

function projectActivityFreshness(raw: unknown): unknown {
  return sub(raw, (f) => pick(f, ['status', 'economicAsOf', 'ticketsAsOf', 'complementsAsOf', 'marketingAsOf', 'relationsAsOf']));
}

/** One row (edition / event / source) of the contact's event activity. */
export function projectActivityRow(raw: unknown): Record<string, unknown> {
  const row = asRecord(raw);
  return {
    ...pick(row, ['rowKey', 'kind']),
    title: clip(row['title'], LABEL_CLIP),
    date: sub(row['date'], (d) => pick(d, ['start', 'end', 'precision', 'timezone'])),
    metrics: projectActivityMetrics(row['metrics']),
    capabilities: projectActivityCapabilities(row['capabilities']),
    coverage: projectActivityCoverage(row['coverage']),
    channelLabels: stringList(row['channelLabels'], 20, 60),
  };
}

function projectActivityMember(raw: unknown): Record<string, unknown> {
  const member = pick(raw, ['memberKey', 'role', 'status', 'restricted', 'resourceId']);
  member['title'] = clip(asRecord(raw)['title'], LABEL_CLIP);
  return member;
}

/** A paged envelope (`content`, `number`, `size`, `totalElements`, `totalPages`, `hasNext`) with projected rows. */
function projectActivityPage(raw: unknown, project: (row: unknown) => unknown, cap: number): unknown {
  return sub(raw, (page) => ({
    items: asArray(page).slice(0, cap).map(project),
    ...pick(page, ['number', 'size', 'totalElements', 'totalPages', 'hasNext']),
  }));
}

/** Overview answer of `GET /users/{id}/event-activity`. */
export function projectActivityOverview(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const history = asRecord(record['history']);
  return {
    ...pick(record, ['contractVersion', 'snapshotToken', 'generatedAt', 'userId']),
    freshness: projectActivityFreshness(record['freshness']),
    history: {
      ...pick(history, ['rowCount']),
      metrics: projectActivityMetrics(history['metrics']),
      coverage: projectActivityCoverage(history['coverage']),
    },
    capabilities: projectActivityCapabilities(record['capabilities']),
    appliedFilters: sub(record['appliedFilters'], (f) => pick(f, ['q', 'kind', 'year'])),
    page: projectActivityPage(record['page'], projectActivityRow, 100),
  };
}

/** Row answer of `GET /users/{id}/event-activity/rows/{rowKey}`. */
export function projectActivityRowDetail(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, ['contractVersion', 'snapshotToken', 'generatedAt', 'groupingReviewRequired', 'editionManagementId']),
    freshness: projectActivityFreshness(record['freshness']),
    row: projectActivityRow(record['row']),
    members: projectActivityPage(record['members'], projectActivityMember, 100),
  };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** `GET /events/{id}/attendance` (nev-data-api `EventAttendance`). */
export function projectEventAttendance(raw: unknown): Record<string, unknown> {
  return pick(raw, [
    'eventId',
    'coverage',
    'isEnded',
    'endedAt',
    'soldTickets',
    'checkedInTickets',
    'checkedInWithoutTime',
    'checkinRate',
    'holders',
    'checkedInHolders',
    'noShowHolders',
    'unknownHolders',
    'upcomingHolders',
    'firstCheckinAt',
    'lastCheckinAt',
    'threshold',
    'builtAt',
  ]);
}

/** `GET /events/{id}/carts` (nev-data-api `EventCarts`). */
export function projectAbandonedCarts(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, [
      'eventId',
      'carts',
      'purchasedBefore',
      'abandoned',
      'recovered',
      'open',
      'recoveryRate',
      'abandonedValueEurCents',
      'recoveredValueEurCents',
      'openValueEurCents',
      'currency',
      'valueUnknownCarts',
      'builtAt',
    ]),
    byMethod: sub(record['byMethod'], (m) => pick(m, ['COUPON', 'CLICK', 'WINDOW', 'ORGANIC', 'UNKNOWN'])),
  };
}

/** `GET /events/admin/events/{id}/ratings/stats` (nev-api `RatingStatsDTO`). */
export function projectRatingStats(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, ['eventId', 'totalRatings', 'totalTickets', 'averageRating', 'completionRate']),
    eventName: clip(record['eventName'], LABEL_CLIP),
    distribution: numberMap(record['distribution'], 10),
  };
}

/** One rating row; the free-text detail is clipped. */
export function projectRating(raw: unknown): Record<string, unknown> {
  const out = pick(raw, ['ticketTypeName', 'rating', 'ratedAt', 'userId', 'userName']);
  const detail = asRecord(raw)['ratingDetail'];
  if (detail !== undefined) out['ratingDetail'] = clip(detail, NOTE_CLIP);
  return out;
}

const LINEUP_MAX_SESSIONS = 100;
const LINEUP_MAX_PERFORMERS = 100;

function projectLineupPerformer(raw: Record<string, unknown>): unknown {
  const performer = asRecord(raw['performer']);
  return {
    ...pick(raw, ['sessionPerformerId', 'displayOrder', 'startTime', 'endTime', 'durationMinutes', 'likeCount']),
    notes: clip(raw['notes'], LABEL_CLIP),
    performer: {
      ...pick(performer, ['id', 'popularity']),
      name: clip(performer['name'], LABEL_CLIP),
      style: clip(performer['style'], 80),
      genres: stringList(performer['genres'], 10, 60),
    },
  };
}

function projectLineupSession(raw: Record<string, unknown>): unknown {
  return {
    ...pick(raw, ['id', 'startDateTime', 'endDateTime', 'displayOrder', 'zoneId', 'isPublished']),
    name: clip(raw['name'], LABEL_CLIP),
    zoneName: clip(raw['zoneName'], LABEL_CLIP),
    notes: clip(raw['notes'], LABEL_CLIP),
    performers: list(raw['performers'], LINEUP_MAX_PERFORMERS, projectLineupPerformer),
  };
}

/** `GET /admin/events/{id}/lineup` (nev-api `LineupPerformersResponse`). */
export function projectLineup(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, ['eventId']),
    eventName: clip(record['eventName'], LABEL_CLIP),
    sessions: list(record['sessions'], LINEUP_MAX_SESSIONS, projectLineupSession),
  };
}

/** `genres` / `genreTags` / `performers` of the event music profile. */
export function projectMusicProfile(raw: unknown): Record<string, unknown> {
  const profile = asRecord(raw);
  return {
    performers: list(profile['performers'], LIST_CAP, (p) => pick(p, ['performerId', 'masterPerformerId', 'source'])),
    genres: list(profile['genres'], LIST_CAP, (g) => ({ macro: clip(g['macro'], 60), source: g['source'] })),
    genreTags: stringList(profile['genreTags'], LIST_CAP, 60),
  };
}

// -- web traffic (EventWebTrafficDTO) -------------------------------------------

function projectQuality(raw: unknown): unknown {
  return sub(raw, (q) => ({
    ...pick(q, ['thresholded', 'otherRowLoss', 'sampled', 'truncated', 'emptyReason', 'schemaRestricted', 'rowCount', 'rowsRead']),
    truncationReasons: stringList(q['truncationReasons'], 10, 80),
  }));
}

/** Common tail of the GA4 blocks: status, quality and the list of what is missing. */
function blockTail(block: Record<string, unknown>): Record<string, unknown> {
  return {
    status: block['status'],
    quality: projectQuality(block['quality']),
    missing: stringList(block['missing'], 10, 80),
  };
}

function projectChannels(raw: unknown): unknown {
  return sub(raw, (block) => ({
    ...blockTail(block),
    dimension: clip(block['dimension'], 60),
    items: list(block['items'], 30, (c) => ({ value: clip(c['value'], 100), label: clip(c['label'], 100), sessions: c['sessions'] })),
  }));
}

/** `GET /api/web-analytics/ga4/events/{id}/traffic` (nev-api `EventWebTrafficDTO`). GA4 property id is not returned. */
export function projectWebTraffic(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, ['eventId', 'from', 'to', 'status', 'dataClass', 'dateSemantics', 'propertyTimeZone', 'queriedAt']),
    reason: clip(record['reason'], NOTE_CLIP),
    mapping: sub(record['mapping'], (m) => ({
      source: m['source'],
      hostName: clip(m['hostName'], LABEL_CLIP),
      pagePathPrefixes: stringList(m['pagePathPrefixes'], 20, LABEL_CLIP),
    })),
    pageSessions: sub(record['pageSessions'], (b) => ({ ...pick(b, ['sessions', 'screenPageViews']), ...blockTail(b) })),
    codeSessions: sub(record['codeSessions'], (b) => ({
      ...pick(b, ['eventOnly', 'campaignNotIdentified', 'ambiguous']),
      ...blockTail(b),
      byCampaign: list(b['byCampaign'], LIST_CAP, (c) => pick(c, ['provider', 'campaignId', 'sessions'])),
    })),
    stages: sub(record['stages'], (b) => ({
      ...blockTail(b),
      items: list(b['items'], 30, (s) => pick(s, ['eventName', 'status', 'eventCount'])),
    })),
    channels: projectChannels(record['channels']),
    sourceMedium: projectChannels(record['sourceMedium']),
    allowedRates: stringList(record['allowedRates'], 10, 40),
    quota: sub(record['quota'], (q) => pick(q, ['tokensPerDayRemaining', 'tokensPerHourRemaining'])),
  };
}

// -- campaign performance (EventCampaignPerformanceDTO) -------------------------

function projectMoneyList(raw: unknown): unknown[] | undefined {
  return list(raw, 10, (m) => pick(m, ['currency', 'amount']));
}

function projectChannelFigures(raw: unknown): unknown {
  return sub(raw, (c) => pick(c, ['sent', 'delivered', 'uniqueOpens', 'uniqueClicks', 'clicks', 'read']));
}

function projectCampaignRow(raw: Record<string, unknown>): unknown {
  return {
    ...pick(raw, ['dataClass', 'dateSemantics', 'dateFiltered', 'status']),
    // The link keeps what identifies the campaign; `evidence` and `decidedBy` (a user e-mail) stay out.
    link: sub(raw['link'], (l) => ({
      ...pick(l, ['linkId', 'status', 'origin', 'provider', 'externalCampaignId', 'campaignState', 'eventId', 'sharedAcrossEvents']),
      campaignName: clip(l['campaignName'], LABEL_CLIP),
      decidedAt: l['decidedAt'],
    })),
    paid: sub(raw['paid'], (p) => ({
      ...pick(p, ['impressions', 'clicks', 'platformResults', 'platformResultsKind', 'accountTimeZone', 'reportedDays', 'connection']),
      spendByCurrency: projectMoneyList(p['spendByCurrency']),
    })),
    owned: sub(raw['owned'], (o) => ({
      email: projectChannelFigures(o['email']),
      sms: projectChannelFigures(o['sms']),
      whatsapp: projectChannelFigures(o['whatsapp']),
      push: projectChannelFigures(o['push']),
    })),
    freshness: sub(raw['freshness'], (f) => pick(f, ['lastDataDay', 'lastSyncedAt'])),
  };
}

/** `GET /api/campaign-event-links/events/{id}/performance` (nev-api `EventCampaignPerformanceDTO`). */
export function projectCampaignPerformance(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    ...pick(record, ['eventId', 'from', 'to', 'paidTotalsCoverage', 'totalsComplete', 'sharedCampaignCount', 'linksRefreshedAt']),
    campaigns: list(record['campaigns'], 100, projectCampaignRow),
    exclusivePaidTotals: sub(record['exclusivePaidTotals'], (t) => ({
      ...pick(t, ['impressions', 'clicks', 'campaignCount']),
      spendByCurrency: projectMoneyList(t['spendByCurrency']),
      providers: stringList(t['providers'], 10, 40),
    })),
    excludedFromTotals: numberMap(record['excludedFromTotals'], 10),
  };
}

// ---------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------

/** Max sample values of a custom field returned, and the clip of each one. */
export const CUSTOM_FIELD_SAMPLE_CAP = 20;
export const CUSTOM_FIELD_SAMPLE_CLIP = 80;

/**
 * `field` of `GET /custom-fields/properties/{name}`. Sample values come from what contacts typed
 * into an admin-defined field, so they are capped and clipped, and the tool says they are shown.
 */
export function projectCustomFieldValues(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const samples = asArray(record['sample_values']);
  return {
    ...pick(record, ['property_name', 'data_type', 'total_records', 'data_type_conflict', 'definition_unverified']),
    display_name: clip(record['display_name'], LABEL_CLIP),
    sample_values: samples
      .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .slice(0, CUSTOM_FIELD_SAMPLE_CAP)
      .map((v) => clip(typeof v === 'string' ? v : String(v), CUSTOM_FIELD_SAMPLE_CLIP)),
    sample_values_total: samples.length,
    sample_values_truncated: samples.length > CUSTOM_FIELD_SAMPLE_CAP,
  };
}
