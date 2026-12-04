/**
 * Event app activity (coverage phase 4, READ).
 *
 *  1. nevent_app_activity — what people did in the organization's event app: between two days (users, sessions,
 *     hourly activity, platforms, sponsors, artists, push, cashless), or right now (active users per minute)
 *
 * ## Why nev-api and not nev-data-api directly
 *
 * nev-data-api exposes `POST /analytics/app-activity` and `POST /analytics/app-activity/realtime`, but its only
 * consumer is nev-api's `AppActivityController` (`GET /admin/app-activity/interaction` and `/realtime`), which
 * adds the checks of the admin panel: ADMIN / OWNER / SUPERADMIN, the `MODULE_SUPERAPP` capability of the plan, the
 * 90-day cap and the ownership check of `eventId`, and enriches the map points and the artist names. Going through
 * nev-api keeps those checks and needs no POST: `nevApiComputePost` is not used and its allow-list did not grow.
 *
 * ## Verified on origin/development (nev-api 9c66ebcb, nev-data-api a8c18ff0)
 *
 *  - Real data: GA4 export in BigQuery (`summary`...), GA4 Data API realtime. No stub.
 *  - No personal data: every block is a count or a sum; no user id, e-mail, device id or IP.
 *  - No writes. Cost: a summary runs about 15 BigQuery queries (cached 5 minutes), so the tool caps the range at
 *    31 days (nev-api allows 90) to stay under the client timeout; the call itself waits {@link TIMEOUTS.HEAVY_MS} (25 s) so the tool
 *    answers "could not be completed or took too long" before the MCP client gives up.
 *  - Only organizations with an app analytics source (today two) have data; the rest get 404 NO_APP_ANALYTICS.
 *  - The realtime answers HTTP 200 with `status: error` when GA4 is unavailable: reported as `unavailable`.
 *
 * @module tools/app-activity
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { NeventApiError } from '../clients/base-client.js';
import { ReadApi, unwrapEnvelope, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asRecord } from './read-support.js';
import { TIMEOUTS } from '../config/timeouts.js';
import { projectAppActivity, projectRealtime } from './ai-projections.js';
import { AppActivitySchema, APP_ACTIVITY_MAX_DAYS, type AppActivityView } from '../schemas/ai-analytics.js';

const DAY_MS = 86_400_000;

/** Whole days from `from` to `to` (both `YYYY-MM-DD`), or `NaN` when either is not a real date. */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || new Date(a).toISOString().slice(0, 10) !== from || new Date(b).toISOString().slice(0, 10) !== to) return NaN;
  return Math.round((b - a) / DAY_MS);
}

/**
 * `YYYY-MM-DD` of the current operational day: a day runs from 06:00 to 06:00 (Europe/Madrid, the zone the
 * app analytics are kept in), so before 06:00 the operational day is still the previous calendar day.
 */
function operationalToday(now = new Date()): string {
  const madrid = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' });
  return madrid.format(new Date(now.getTime() - 6 * 3_600_000));
}

/** The last COMPLETE operational day. */
function yesterday(now = new Date()): string {
  return new Date(Date.parse(`${operationalToday(now)}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}

/** Explain the answers that mean "this organization has no app data" instead of a bare status. */
function explainAppError(caught: unknown) {
  if (caught instanceof NeventApiError) {
    const { type, code } = caught.neventError;
    if (code === 'NO_APP_ANALYTICS' || type === 'not_found') {
      return invalidRequest(
        'This organization has no app activity to read: the event app analytics are only connected for some organizations (or the event_id does not belong to this one). Do not retry.',
        'no_app_analytics'
      );
    }
    if (type === 'authentication_error' && code === 'forbidden') {
      return invalidRequest(
        'The app activity needs the Admin or Owner role and a plan that includes the event app module. Do not retry.',
        'app_module_unavailable'
      );
    }
  }
  return explainError(caught);
}

/**
 * Register the app activity tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerAppActivityTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_app_activity',
    `Read how people use the organization\'s event app (the festival / club app). view "summary" (default): between two days (from, to; default the last 7 complete days, at most ${APP_ACTIVITY_MAX_DAYS}; a day runs from 06:00 to 06:00) it gives active users, sessions, logins, events and agenda saves; adoption (app users and how many match a contact); users per platform; push received / opened / tapped; events per day and per hour of the day (series to chart); WhatsApp taps by hour; sponsor impressions and reach; artists most added to the agenda; map points of interest; cashless views, recharge clicks and top-ups; and today so far. coverage.missing_days lists days whose data is not loaded yet: do not present those as zero. view "realtime": active users now and per minute over the last 30 minutes (a line chart); it can answer unavailable. Counts only: no person is identified. Only organizations with the event app connected have data; others answer that there is none. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role and the app module in the plan. Also known as: actividad de la app, uso de la app del evento, superapp, usuarios activos, usuarios en tiempo real, agenda, patrocinadores en la app (Contenido > App).`,
    AppActivitySchema,
    { title: 'App activity', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_app_activity');
      if (denied) return err(denied);

      const view: AppActivityView = params.view ?? 'summary';
      const misplaced = rejectInapplicableParams(params, view, { summary: ['from', 'to', 'event_id'], realtime: [] }, ['from', 'to', 'event_id']);
      if (misplaced) return err(misplaced);

      try {
        if (view === 'realtime') {
          const data = unwrapEnvelope(await api.nevApi('/admin/app-activity/realtime'));
          return ok({ view, ...projectRealtime(data) });
        }

        const to = params.to ?? yesterday();
        const from = params.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 6 * DAY_MS).toISOString().slice(0, 10);
        const span = daysBetween(from, to);
        if (!Number.isNaN(span) && to > operationalToday()) {
          return err(invalidRequest(`to is in the future (today's operational day is ${operationalToday()}).`, 'future_date', 'to'));
        }
        if (Number.isNaN(span)) return err(invalidRequest('from and to must be real dates (YYYY-MM-DD).', 'invalid_date'));
        if (span < 0) return err(invalidRequest('from must not be after to.', 'invalid_range', 'from'));
        if (span + 1 > APP_ACTIVITY_MAX_DAYS) {
          return err(invalidRequest(`At most ${APP_ACTIVITY_MAX_DAYS} days per call (asked ${span + 1}). Ask in several ranges.`, 'range_too_large', 'from'));
        }
        const query: ReadParams = { from, to, eventId: params.event_id };
        const data = unwrapEnvelope(await api.nevApi('/admin/app-activity/interaction', query, TIMEOUTS.HEAVY_MS));
        if (Object.keys(asRecord(data)).length === 0) {
          return err(invalidRequest('The app activity came back empty. Try again in a moment.', 'empty_response'));
        }
        return ok({ view, from, to, ...projectAppActivity(data) });
      } catch (caught) {
        if (caught instanceof NeventApiError && caught.neventError.code === 'network_error') {
          return err(invalidRequest('The app activity could not be completed or took too long (no se pudo completar o tardó demasiado). Ask for a shorter range (a few days).', 'app_activity_timeout'));
        }
        return err(explainAppError(caught));
      }
    }
  );
}
