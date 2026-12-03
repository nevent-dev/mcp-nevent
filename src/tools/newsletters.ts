/**
 * Newsletter statistics (coverage phase 3, READ).
 *
 *  1. nevent_newsletter_stats — the newsletters (subscription forms / widgets) with their figures, one in detail,
 *     new subscribers per day, and form traffic over time
 *
 * Aggregates only: the subscriber list (`GET /newsletters/{id}/subscribers`: e-mail, name, phone, birth date...)
 * is deliberately not exposed, so this tool is safe for the support bot and for read-only connections.
 *
 * ## Endpoints (nev-api NewsletterRestController, verified on origin/development)
 *
 * | view          | endpoint                                  | notes |
 * |---------------|-------------------------------------------|-------|
 * | list          | GET /newsletters                          | class-level ADMIN / OWNER / SUPERADMIN; tenant from the JWT; Spring page; counters as last computed |
 * | detail        | GET /newsletters/{id}                     | same; 404 for another tenant's newsletter |
 * | daily_signups | GET /newsletters/{id}/analytics/daily     | one count per day (`days` 1-365); real data |
 * | traffic       | GET /newsletters/{id}/analytics/temporal  | views / submissions / conversion per day, week and month (`days` 1-365); real data |
 *
 * ## Not used, and why
 *
 *  - `GET /newsletters/{id}/stats` recomputes and SAVES the subscriber counters before answering, so it is not a read.
 *  - `GET /newsletters/{id}/widget/analytics` answers hard-coded sample numbers (views 1250, subscriptions 89,
 *    conversion 7.12 %): "Por ahora retornar datos de ejemplo" in the controller. Never exposed.
 *  - `GET /newsletters/{id}/metrics` returns the same counters as `detail` plus empty placeholder lists (TODO in the facade).
 *
 * @module tools/newsletters
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asRecord, asArray } from './read-support.js';
import { projectNewsletter, projectDailySignups, projectTraffic } from './channel-projections.js';
import { NewsletterStatsSchema, NEWSLETTER_LIST_DEFAULT_SIZE, type NewsletterView } from '../schemas/newsletters.js';

const VIEW_PARAMS: Readonly<Record<NewsletterView, readonly string[]>> = {
  list: ['search', 'page', 'page_size'],
  detail: ['newsletter_id'],
  daily_signups: ['newsletter_id', 'days'],
  traffic: ['newsletter_id', 'days', 'granularity'],
};

const VIEW_PARAM_NAMES = [...new Set(Object.values(VIEW_PARAMS).flat())];

const DEFAULT_DAYS = 30;

/**
 * Register the newsletter statistics tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerNewsletterTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_newsletter_stats',
    'Read how the newsletters of the organization are doing: the subscription forms / widgets people sign up with. view "list" (default): every newsletter with its subscribers (total, confirmed, pending confirmation, unsubscribed), form views, submissions and conversion rate. view "detail": one newsletter (needs newsletter_id). view "daily_signups": new subscribers per day for the last N days. view "traffic": form views, unique views, submissions and conversion per day, week or month. Figures only: the people who subscribed (e-mails, names) are not returned. The subscriber counters are the ones Nevent computed last, so a brand-new signup can take a moment to show. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: newsletter, boletín, suscriptores, suscripciones, formulario de suscripción, altas y bajas (Audiencia > Newsletters).',
    NewsletterStatsSchema,
    { title: 'Newsletter statistics', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_newsletter_stats');
      if (denied) return err(denied);

      const view: NewsletterView = params.view ?? 'list';
      const misplaced = rejectInapplicableParams(params, view, VIEW_PARAMS, VIEW_PARAM_NAMES);
      if (misplaced) return err(misplaced);
      if (view !== 'list' && params.newsletter_id === undefined) {
        return err(invalidRequest(`View "${view}" needs newsletter_id (from view "list").`, 'newsletter_id_required', 'newsletter_id'));
      }

      try {
        if (view === 'list') {
          const size = params.page_size ?? NEWSLETTER_LIST_DEFAULT_SIZE;
          const page = params.page ?? 0;
          const query: ReadParams = { page, size, sortBy: 'createdAt', sortDir: 'desc', search: params.search };
          const raw = await api.nevApi('/newsletters', query);
          const paged = asRecord(raw);
          return ok({
            view,
            newsletters: asArray(raw).map((n) => projectNewsletter(n, false)),
            page: typeof paged['number'] === 'number' ? paged['number'] : page,
            page_size: size,
            totalElements: paged['totalElements'],
            totalPages: paged['totalPages'],
          });
        }

        const id = encodeURIComponent(params.newsletter_id!);
        const days = params.days ?? DEFAULT_DAYS;
        switch (view) {
          case 'detail':
            return ok({ view, newsletter: projectNewsletter(await api.nevApi(`/newsletters/${id}`), true) });
          case 'daily_signups':
            return ok({ view, newsletter_id: params.newsletter_id, days, ...projectDailySignups(await api.nevApi(`/newsletters/${id}/analytics/daily`, { days })) });
          case 'traffic': {
            const granularity = params.granularity ?? 'day';
            return ok({ view, newsletter_id: params.newsletter_id, days, ...projectTraffic(await api.nevApi(`/newsletters/${id}/analytics/temporal`, { days }), granularity) });
          }
        }
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
