/**
 * Zod validation schemas of the AI and advanced analytics tools (coverage phase 4).
 *
 *  1. nevent_churn_risk         — READ: nev-api GET /ai/predictive/churn/high-risk
 *  2. nevent_best_send_time     — READ: GET /ai/strategy/send-time[/analysis]
 *  3. nevent_campaign_benchmark — READ: GET /campaign-analytics/benchmark, /{id}/pulse
 *  4. nevent_anomalies          — READ: GET /ai/anomalies[/stats|/campaign/{id}|/severity/{s}]
 *  5. nevent_template_history   — READ: GET /templates/{id}/versions, /analyses[/latest]
 *  6. nevent_monthly_report     — READ: GET /campaign-reports/monthly
 *  7. nevent_app_activity       — READ: GET /admin/app-activity/interaction, /realtime
 *  8. nevent_export             — WRITE: GET /export/event/{id}/attendants, /sales, /export/segment/{id}/members
 *
 * The tenant is never a parameter: nev-api resolves it from the JWT. Ids are rejected when they are
 * only dots (`.` / `..`), which `encodeURIComponent` would leave as path traversal segments.
 *
 * @module schemas/ai-analytics
 */

import { z } from 'zod';

/** A Mongo / Nevent id: only letters, digits, `_` and `-` (so no `.`, `..` or separator can reach a path); the lookahead keeps a dot-only id out even if the class is ever widened. */
const entityId = (what: string) =>
  z.string().regex(/^(?!\.+$)[A-Za-z0-9_-]{1,64}$/, `Must be a ${what} ID`);

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

// ---------------------------------------------------------------------------
// nevent_churn_risk
// ---------------------------------------------------------------------------

export const CHURN_LIST_DEFAULT = 20;
export const CHURN_LIST_MAX = 50;

export const ChurnRiskSchema = {
  risk_level: z
    .enum(['CRITICAL', 'HIGH'])
    .optional()
    .describe('Only list the contacts of this risk level (default: both). The counts always cover both levels.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(CHURN_LIST_MAX)
    .optional()
    .describe(`How many of the highest-risk contacts to list (default ${CHURN_LIST_DEFAULT}, max ${CHURN_LIST_MAX}). Ignored in restricted sessions, which only get the counts.`),
};

// ---------------------------------------------------------------------------
// nevent_best_send_time
// ---------------------------------------------------------------------------

export const SEND_TIME_VIEWS = ['recommendation', 'breakdown'] as const;
export type SendTimeView = (typeof SEND_TIME_VIEWS)[number];

export const BestSendTimeSchema = {
  view: z
    .enum(SEND_TIME_VIEWS)
    .optional()
    .describe(
      'recommendation (default): the single best day and hour to send, with its confidence. ' +
      'breakdown: average open rate for every hour of the day and every day of the week (series to chart).'
    ),
};

// ---------------------------------------------------------------------------
// nevent_campaign_benchmark
// ---------------------------------------------------------------------------

export const BENCHMARK_VIEWS = ['benchmark', 'pulse'] as const;
export type BenchmarkView = (typeof BENCHMARK_VIEWS)[number];

export const CampaignBenchmarkSchema = {
  view: z
    .enum(BENCHMARK_VIEWS)
    .optional()
    .describe(
      'benchmark (default): the organization\'s own average open, click and bounce rates over the last 90 days. ' +
      'pulse (needs campaign_id): one sent campaign against that average and against the Nevent platform, with its health score.'
    ),
  campaign_id: entityId('campaign').optional().describe('Campaign ID, from nevent_list_campaigns. Required for view "pulse"; not valid for "benchmark".'),
};

// ---------------------------------------------------------------------------
// nevent_anomalies
// ---------------------------------------------------------------------------

export const ANOMALY_VIEWS = ['list', 'stats', 'campaign', 'severity'] as const;
export type AnomalyView = (typeof ANOMALY_VIEWS)[number];
export const ANOMALY_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export const ANOMALY_LIST_MAX = 50;

export const AnomaliesSchema = {
  view: z
    .enum(ANOMALY_VIEWS)
    .optional()
    .describe(
      'list (default): the unresolved anomalies, newest first. ' +
      'stats: how many there are per severity. ' +
      'campaign (needs campaign_id): every anomaly detected on one campaign. ' +
      'severity (needs severity): the unresolved anomalies of one severity.'
    ),
  campaign_id: entityId('campaign').optional().describe('Only for view "campaign": Campaign ID.'),
  severity: z.enum(ANOMALY_SEVERITIES).optional().describe('Only for view "severity".'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ANOMALY_LIST_MAX)
    .optional()
    .describe(`Only for the list views: how many to return (default 20, max ${ANOMALY_LIST_MAX}).`),
};

// ---------------------------------------------------------------------------
// nevent_template_history
// ---------------------------------------------------------------------------

export const TEMPLATE_HISTORY_VIEWS = ['versions', 'analyses', 'latest_analysis'] as const;
export type TemplateHistoryView = (typeof TEMPLATE_HISTORY_VIEWS)[number];
export const TEMPLATE_ANALYSES_MAX = 20;

export const TemplateHistorySchema = {
  template_id: entityId('template').describe('Template ID, from nevent_list_templates.'),
  view: z
    .enum(TEMPLATE_HISTORY_VIEWS)
    .optional()
    .describe(
      'versions (default): every saved version of the template, newest first (no HTML). ' +
      'analyses: the stored quality analyses of the template, newest first, with their scores (series to chart). ' +
      'latest_analysis: the most recent analysis with its recommended actions.'
    ),
  page: z.number().int().min(0).max(100).optional().describe('Only for view "analyses": page number, from 0.'),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(TEMPLATE_ANALYSES_MAX)
    .optional()
    .describe(`Only for view "analyses": analyses per page (default 10, max ${TEMPLATE_ANALYSES_MAX}).`),
};

// ---------------------------------------------------------------------------
// nevent_monthly_report
// ---------------------------------------------------------------------------

export const MonthlyReportSchema = {
  year: z.number().int().min(2020).max(2100).describe('Year of the report, e.g. 2026.'),
  month: z.number().int().min(1).max(12).describe('Month of the report, 1 to 12.'),
};

// ---------------------------------------------------------------------------
// nevent_app_activity
// ---------------------------------------------------------------------------

export const APP_ACTIVITY_VIEWS = ['summary', 'realtime'] as const;
export type AppActivityView = (typeof APP_ACTIVITY_VIEWS)[number];
export const APP_ACTIVITY_MAX_DAYS = 31;

export const AppActivitySchema = {
  view: z
    .enum(APP_ACTIVITY_VIEWS)
    .optional()
    .describe(
      'summary (default): what people did in the event app between two days (users, sessions, hourly activity, platforms, sponsors, artists, push, cashless). ' +
      'realtime: active users right now and per minute over the last 30 minutes.'
    ),
  from: isoDay.optional().describe(`Only for view "summary": first day, YYYY-MM-DD (default: 6 days before "to"). A day runs from 06:00 to 06:00. At most ${APP_ACTIVITY_MAX_DAYS} days between from and to.`),
  to: isoDay.optional().describe('Only for view "summary": last day, YYYY-MM-DD (default: yesterday, the last complete day).'),
  event_id: entityId('event').optional().describe('Only for view "summary": Event ID, used to name the points of interest of the map.'),
};

// ---------------------------------------------------------------------------
// nevent_export
// ---------------------------------------------------------------------------

export const EXPORT_KINDS = ['attendants', 'sales', 'segment_members'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export const ExportSchema = {
  kind: z
    .enum(EXPORT_KINDS)
    .describe(
      'attendants: the attendees of one event (needs event_id). ' +
      'sales: the products sold at one event (needs event_id). ' +
      'segment_members: the members of one segment (needs segment_id).'
    ),
  event_id: entityId('event').optional().describe('Event ID. Required for kinds "attendants" and "sales"; not valid for "segment_members".'),
  segment_id: entityId('segment').optional().describe('Segment ID. Required for kind "segment_members"; not valid for the others.'),
  confirmed: z
    .boolean()
    .optional()
    .describe('Leave unset on the first call. Set true only after the user has explicitly agreed to create a spreadsheet with the personal data of those people, together with confirmation_token.'),
  confirmation_token: z
    .string()
    .min(20)
    .max(200)
    .optional()
    .describe('The confirmation_token returned by the preview (the first call without confirmed), unchanged. Required together with confirmed=true: a confirmed call without it, with an expired one (10 minutes), or for another event / segment than the preview does not create the file and answers a new preview.'),
};
