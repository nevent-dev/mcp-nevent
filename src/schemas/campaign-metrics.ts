/**
 * Zod validation schemas for the campaign performance tools (MCP 1.8.0).
 *
 * Covers two read tools backed by nev-api (not the analytics warehouse):
 *  1. nevent_get_campaign_metrics     — GET /campaigns/{id}/metrics (view summary), /sms-metrics/campaign/{id}/stats,
 *                                       /campaigns/{id}/push-analytics and /sms-analytics
 *  2. nevent_list_campaign_recipients — GET /campaigns/{id}/recipients
 *
 * Design principles:
 * - Parameters are snake_case for the agent; the handler maps them to the
 *   backend's names (`page_size` → `size`, `segment_id` → `segmentId`).
 * - `status` mirrors the recipient states nev-api filters on exactly.
 * - Pagination is capped at 100 rows per page: recipient rows carry PII and a
 *   larger page would flood the model's context for no analytical gain.
 *
 * @module schemas/campaign-metrics
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/**
 * Campaign identifier. Not constrained to a 24-hex ObjectId: campaign ids are
 * echoed back by other tools (`nevent_list_campaigns`, `nevent_create_campaign`)
 * and are passed straight through to nev-api, which owns the validation.
 */
const campaignId = z
  .string()
  .min(1)
  .describe(
    'Campaign ID. Get it from nevent_list_campaigns, or from the response of nevent_create_campaign.'
  );

/**
 * Recipient delivery states nev-api can filter on for a campaign.
 * Note the plural on BOUNCES/UNSUBSCRIBES — that is the backend's own naming.
 */
export const CAMPAIGN_RECIPIENT_STATUS_VALUES = [
  'SCHEDULED',
  'DELIVERED',
  'OPENED',
  'CLICKED',
  'BOUNCES',
  'UNSUBSCRIBES',
] as const;

// ---------------------------------------------------------------------------
// Tool 1: nevent_get_campaign_metrics
// ---------------------------------------------------------------------------

/**
 * Input schema for `nevent_get_campaign_metrics`.
 *
 * Returns the operational delivery and engagement counters nev-api holds for a
 * campaign — sent, delivered, bounces, opens, clicks, unsubscribes, the derived
 * rates, and the conversion counters (carts, purchases, revenue).
 */
/** Views of `nevent_get_campaign_metrics`. `summary` is the original behaviour (email-style counters). */
export const CAMPAIGN_METRICS_VIEWS = ['summary', 'sms_stats', 'push_timeline', 'sms_timeline'] as const;
export type CampaignMetricsView = (typeof CAMPAIGN_METRICS_VIEWS)[number];

/** Aggregation of the timeline views (nev-api AggregationType). */
export const CAMPAIGN_TIMELINE_AGGREGATIONS = ['DAILY', 'HOURLY'] as const;

/** Longest window a timeline may cover: an hourly series over a whole year would flood the context. */
export const CAMPAIGN_TIMELINE_MAX_DAYS = 90;

export const GetCampaignMetricsSchema = {
  campaign_id: campaignId,

  view: z
    .enum(CAMPAIGN_METRICS_VIEWS)
    .optional()
    .describe(
      'summary (default): delivery, engagement and conversion counters of the campaign (email-style: opens, clicks, bounces, unsubscribes, carts, purchases, revenue). ' +
      'sms_stats: for an SMS campaign, messages queued / sent / delivered / failed and the delivery rate. ' +
      'push_timeline: for a push campaign, sent / delivered / clicked / failed over time (needs start_date and end_date). ' +
      'sms_timeline: for an SMS campaign, sent / delivered / failed / clicked over time (needs start_date and end_date).'
    ),

  start_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD')
    .optional()
    .describe('push_timeline / sms_timeline only: first day, YYYY-MM-DD (UTC, inclusive).'),

  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD')
    .optional()
    .describe(`push_timeline / sms_timeline only: last day, YYYY-MM-DD (UTC, inclusive). Max window ${CAMPAIGN_TIMELINE_MAX_DAYS} days.`),

  aggregation: z
    .enum(CAMPAIGN_TIMELINE_AGGREGATIONS)
    .optional()
    .describe('push_timeline / sms_timeline only: DAILY (default) or HOURLY buckets. Prefer DAILY unless the window is a few days.'),

  event_type: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .optional()
    .describe('push_timeline / sms_timeline only: keep one event type. Push: Sent, Delivered, Clicked, Failed. SMS: Sent, Delivered, Failed, Clicked.'),
};

// ---------------------------------------------------------------------------
// Tool 2: nevent_list_campaign_recipients
// ---------------------------------------------------------------------------

/**
 * Input schema for `nevent_list_campaign_recipients`.
 *
 * Paginated per-recipient drill-down for a campaign: who was targeted and what
 * happened to their message.
 */
export const ListCampaignRecipientsSchema = {
  campaign_id: campaignId,

  status: z
    .enum(CAMPAIGN_RECIPIENT_STATUS_VALUES)
    .optional()
    .describe(
      'Filter recipients by delivery state. SCHEDULED = queued but not sent; ' +
      'DELIVERED = accepted by the receiving server; OPENED / CLICKED = engaged; ' +
      'BOUNCES = delivery failed; UNSUBSCRIBES = opted out from this send. ' +
      'Omit to return every recipient.'
    ),

  search: z
    .string()
    .optional()
    .describe('Free-text search across recipient name and email address.'),

  segment_id: z
    .string()
    .optional()
    .describe(
      'Restrict the listing to recipients that came from one segment. ' +
      'Useful on multi-segment campaigns to compare which segment engaged. ' +
      'Get segment IDs from nevent_list_segments.'
    ),

  page: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Zero-based page number. Default: 0 (first page).'),

  page_size: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Recipients per page (1-100). Default: 25. ' +
      'Keep this small — recipient rows contain personal data and large pages waste context.'
    ),
};
