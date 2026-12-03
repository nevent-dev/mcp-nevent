/**
 * Zod validation schemas for the newsletter statistics tool (coverage phase 3).
 *
 *  1. nevent_newsletter_stats — READ: nev-api GET /newsletters, /newsletters/{id}, /{id}/analytics/daily, /{id}/analytics/temporal
 *
 * Aggregates only: the subscriber list (`/{id}/subscribers`: e-mail, name, phone) is deliberately not
 * offered. The tenant is never a parameter: nev-api resolves it from the JWT.
 *
 * @module schemas/newsletters
 */

import { z } from 'zod';

export const NEWSLETTER_VIEWS = ['list', 'detail', 'daily_signups', 'traffic'] as const;
export type NewsletterView = (typeof NEWSLETTER_VIEWS)[number];

export const NEWSLETTER_LIST_DEFAULT_SIZE = 20;
export const NEWSLETTER_LIST_MAX_SIZE = 50;
export const NEWSLETTER_MAX_DAYS = 365;

export const NEWSLETTER_TRAFFIC_GRANULARITIES = ['day', 'week', 'month'] as const;

/** Newsletter ids are Mongo ObjectIds; the pattern only keeps path-breaking characters out. */
const newsletterId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a newsletter ID');

/**
 * Input schema for `nevent_newsletter_stats`.
 */
export const NewsletterStatsSchema = {
  view: z
    .enum(NEWSLETTER_VIEWS)
    .optional()
    .describe(
      'list (default): the newsletters (subscription forms / widgets) with their subscriber and conversion figures. ' +
      'detail: one newsletter (needs newsletter_id). ' +
      'daily_signups: new subscribers per day (needs newsletter_id). ' +
      'traffic: form views, unique views, submissions and conversion over time (needs newsletter_id).'
    ),
  newsletter_id: newsletterId.optional().describe('Newsletter ID, from view "list". Required for the other views.'),
  search: z.string().trim().min(1).max(100).optional().describe('Only for view "list": text to look for in the newsletter name or description.'),
  page: z.number().int().min(0).max(1000).optional().describe('Only for view "list": page number, from 0.'),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(NEWSLETTER_LIST_MAX_SIZE)
    .optional()
    .describe(`Only for view "list": newsletters per page (default ${NEWSLETTER_LIST_DEFAULT_SIZE}, max ${NEWSLETTER_LIST_MAX_SIZE}).`),
  days: z
    .number()
    .int()
    .min(1)
    .max(NEWSLETTER_MAX_DAYS)
    .optional()
    .describe(`Only for views "daily_signups" and "traffic": how many days back to look (default 30, max ${NEWSLETTER_MAX_DAYS}).`),
  granularity: z
    .enum(NEWSLETTER_TRAFFIC_GRANULARITIES)
    .optional()
    .describe('Only for view "traffic": one point per day (default), week or month.'),
};
