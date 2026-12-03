/**
 * Zod validation schemas for the contact (fan) read tools.
 *
 *  1. nevent_search_contacts — nev-api GET /users/search
 *  2. nevent_get_contact     — nev-api /users/{id}[/purchases|/events|/marketing_interactions|/event-activity],
 *                              nev-data-api /fan-attendance/{id}, /analytics/user-interactions
 *  3. nevent_fan_stats       — nev-api GET /users/fan-stats and GET /users/full (metric ranking)
 *
 * Contacts are personal data. Schemas keep pages small and never accept free-form backend params.
 *
 * @module schemas/contacts
 */

import { z } from 'zod';

/** nev-api and nev-data-api accept user ids of this shape. */
const userId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a contact ID')
  .describe('Contact ID. Get it from nevent_search_contacts or from a sales / segment row.');

// ---------------------------------------------------------------------------
// nevent_search_contacts
// ---------------------------------------------------------------------------

export const SEARCH_CONTACTS_MIN_QUERY = 2;

/**
 * Input schema for `nevent_search_contacts`.
 */
export const SearchContactsSchema = {
  query: z
    .string()
    .trim()
    .min(SEARCH_CONTACTS_MIN_QUERY)
    .max(100)
    .describe(
      'Name, surname, email or phone (partial text works, at least 2 characters). ' +
      'Examples: "garcia", "maria.l", "+34 6". Returns at most 10 contacts ordered by relevance.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_get_contact
// ---------------------------------------------------------------------------

/** Views of `nevent_get_contact`. */
export const CONTACT_VIEWS = [
  'profile',
  'purchases',
  'events',
  'event_activity',
  'attendance',
  'interactions',
] as const;
export type ContactView = (typeof CONTACT_VIEWS)[number];

/** Row kinds of the event-activity history. */
export const EVENT_ACTIVITY_KINDS = ['EDITION', 'EVENT_GROUP', 'EVENT', 'SOURCE', 'UNASSIGNED'] as const;

export const CONTACT_MAX_PAGE_SIZE = 50;
export const CONTACT_INTERACTIONS_MAX_DAYS = 365;

/**
 * Input schema for `nevent_get_contact`.
 */
export const GetContactSchema = {
  user_id: userId,

  view: z
    .enum(CONTACT_VIEWS)
    .optional()
    .describe(
      'What to read. profile (default): contact data, labels, consents and totals. ' +
      'purchases: the contact\'s purchases, newest first (capped at 50). events: events the contact bought tickets for (capped at 50). ' +
      'event_activity: history grouped by edition / event with figures; pass row_key + snapshot_token to open one row. ' +
      'attendance: events attended by status (needs published contact profiles). ' +
      'interactions: email / push / SMS interaction timeline (opens, clicks…).'
    ),

  since_days: z
    .number()
    .int()
    .min(1)
    .max(CONTACT_INTERACTIONS_MAX_DAYS)
    .optional()
    .describe(`interactions only: look back this many days (1-${CONTACT_INTERACTIONS_MAX_DAYS}). Default 90.`),

  activity_query: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('event_activity only: text filter on the titles and channels of the rows (max 120 chars).'),

  kind: z
    .enum(EVENT_ACTIVITY_KINDS)
    .optional()
    .describe('event_activity only: keep one kind of row.'),

  year: z
    .string()
    .regex(/^\d{4}$/, 'Must be a 4-digit year')
    .optional()
    .describe('event_activity only: celebration year, e.g. "2026".'),

  row_key: z
    .string()
    .regex(/^(?!\.+$)[A-Za-z0-9_:.\-~]{1,200}$/, 'Must be a rowKey returned by the event_activity overview')
    .optional()
    .describe('event_activity only: open ONE row (figures, coverage and its first members). Copy rowKey from the overview; also needs snapshot_token.'),

  snapshot_token: z
    .string()
    .regex(/^[A-Za-z0-9_.\-=~]{1,500}$/, 'Must be the snapshotToken of the overview')
    .optional()
    .describe('event_activity only: snapshotToken of the overview response, required with row_key so both reads see the same data.'),

  page: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('event_activity only: zero-based page of rows. Default 0.'),

  page_size: z
    .number()
    .int()
    .min(1)
    .max(CONTACT_MAX_PAGE_SIZE)
    .optional()
    .describe(`event_activity only: rows per page (1-${CONTACT_MAX_PAGE_SIZE}). Default 25.`),
};

// ---------------------------------------------------------------------------
// nevent_fan_stats
// ---------------------------------------------------------------------------

/** Views of `nevent_fan_stats`. */
export const FAN_STATS_VIEWS = ['overview', 'top_fans'] as const;
export type FanStatsView = (typeof FAN_STATS_VIEWS)[number];

export const FAN_RANK_FIELDS = ['total_spent', 'experiences'] as const;
export const TOP_FANS_DEFAULT_SIZE = 10;
export const TOP_FANS_MAX_SIZE = 25;

const cents = z.number().int().min(0).max(1_000_000_000_000);

/**
 * Input schema for `nevent_fan_stats`.
 */
export const FanStatsSchema = {
  view: z
    .enum(FAN_STATS_VIEWS)
    .optional()
    .describe(
      'overview (default): total fans, new fans in the last 30 days against the previous 30, and the monthly sign-ups of the last 12 months. ' +
      'top_fans: the ranking of fans by total spend or by number of events (needs published contact profiles).'
    ),

  rank_by: z
    .enum(FAN_RANK_FIELDS)
    .optional()
    .describe('top_fans only: total_spent (default; EUR cents from the warehouse snapshot) or experiences (distinct events with a valid ticket).'),

  order: z
    .enum(['desc', 'asc'])
    .optional()
    .describe('top_fans only: desc (default, biggest first) or asc.'),

  min_spent_cents: cents.optional().describe('top_fans only: keep fans who spent at least this many cents.'),
  max_spent_cents: cents.optional().describe('top_fans only: keep fans who spent at most this many cents.'),
  min_experiences: z.number().int().min(0).max(100_000).optional().describe('top_fans only: keep fans with at least this many events.'),
  max_experiences: z.number().int().min(0).max(100_000).optional().describe('top_fans only: keep fans with at most this many events.'),

  page: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('top_fans only: zero-based page. Default 0.'),

  page_size: z
    .number()
    .int()
    .min(1)
    .max(TOP_FANS_MAX_SIZE)
    .optional()
    .describe(`top_fans only: fans per page (1-${TOP_FANS_MAX_SIZE}). Default ${TOP_FANS_DEFAULT_SIZE}. Rows carry names and emails.`),
};
