/**
 * AI and advanced analytics, read side (coverage phase 4, READ).
 *
 *  1. nevent_churn_risk         — contacts at risk of leaving (stored predictions)
 *  2. nevent_best_send_time     — best day and hour to send, from the last 90 days of campaigns
 *  3. nevent_campaign_benchmark — own averages, and one campaign against them and against the platform
 *  4. nevent_anomalies          — statistical anomalies detected on campaigns
 *  5. nevent_template_history   — saved versions and stored quality analyses of a template
 *  6. nevent_monthly_report     — the monthly campaign report (aggregates)
 *
 * Every endpoint was verified on nev-api `origin/development` (9c66ebcb): tenant from the JWT, role
 * ADMIN / OWNER / SUPERADMIN. Five of the six tools only read stored data (no LLM call, no write). The sixth,
 * `nevent_monthly_report`, may START one background generation (BigQuery + an AI-written narrative, saved in
 * `monthly_reports`) when the month is not cached: see "The monthly report" below. Only GET goes through
 * `ReadApi`; `nevApiComputePost` is not used and its allow-list did not grow.
 *
 * ## Endpoints used
 *
 * | tool               | endpoint                                             | notes |
 * |--------------------|------------------------------------------------------|-------|
 * | churn_risk         | GET /ai/predictive/churn/high-risk                   | stored predictions (nightly batch, max 1000 contacts per tenant, 7-day validity); rule based, no LLM; `userId` only |
 * | best_send_time     | GET /ai/strategy/send-time, /send-time/analysis      | real, 90 days; confidence 0 = built-in Tuesday 10:00 default (no data) |
 * | campaign_benchmark | GET /campaign-analytics/benchmark, /{id}/pulse       | real; the benchmark rates arrive as strings ("21.30%") |
 * | anomalies          | GET /ai/anomalies, /stats, /campaign/{id}, /severity/{s} | real z-scores; unbounded lists, capped here |
 * | template_history   | GET /templates/{id}/versions, /analyses, /analyses/latest | versions carry full HTML / MJML: not returned |
 * | monthly_report     | GET /campaign-reports/monthly                        | 202 while it is being generated (see below) |
 *
 * ## Dropped, and why
 *
 *  - `GET /ai/predictive/channel-mix/{segmentId}`: a STUB. It answers the same hard-coded shares for every
 *    segment (`sampleSize` always 0) and SAVES a row per call, even for an id that does not exist.
 *  - `POST /campaign-analytics/{id}/analyze`: deletes the stored insights first, then makes an unmetered
 *    Gemini call, then writes insights, template scores and anomalies. Up to 120 s. Not a read.
 *  - `POST /templates/{id}/analyze`: unmetered Gemini call that saves a new analysis row on every call; may
 *    exceed 30 s. The stored analyses are read here instead (`nevent_template_history`).
 *  - `POST /ai/roi/forecast/{campaignId}`: POST that saves a forecast row per call, and answers hard-coded
 *    industry averages with fewer than 5 campaigns.
 *  - `POST /ai/ab-variants/generate`: saves an experiment and its variants, debits the tenant's AI generation
 *    quota, runs 2-4 sequential LLM generations (minutes).
 *  - `GET /campaign-reports/monthly/pdf`: answers the PDF bytes (no link), and only for a COMPLETE report.
 *
 * ## The monthly report is a read-or-trigger GET
 *
 * With no fresh cached report nev-api (`MonthlyReportFacade.getReport`) answers 202 and starts ONE background
 * generation per month: BigQuery queries plus the generation of the narrative blocks with an LLM, persisted in
 * `monthly_reports`. It is what opening the report in the admin does and it debits no tenant credit, so it stays a
 * READ tool for normal (Admin / Owner) sessions, but it can cost the platform BigQuery and LLM money. Hence:
 *
 *  - the month is validated BEFORE any call: not in the future and not older than {@link MONTHLY_REPORT_MAX_AGE_MONTHS}
 *    months, counted in Europe/Madrid, so a model cannot start generations for arbitrary months;
 *  - the tool is excluded from bearer-passthrough (the support bot) and from read-only OAuth clients
 *    (`EXCLUDED_TOOLS_BEARER_PASSTHROUGH` / `EXCLUDED_TOOLS_READONLY_CLIENT`): a restricted session must not be able
 *    to start platform-cost generation;
 *  - the answer says when the report is still being generated, so the model asks again once instead of looping,
 *    and the description tells it not to request many months in a loop;
 *  - a report that ended in ERROR is an error answer (do not retry), a PARTIAL one carries a note and no narrative.
 *
 * @module tools/ai-analytics
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { shouldMaskPersonalData } from '../call-context.js';
import { NeventApiError } from '../clients/base-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asArray, asRecord } from './read-support.js';
import {
  projectChurnUser,
  summarizeChurn,
  projectSendTime,
  projectSendTimeBreakdown,
  projectBenchmark,
  projectPulse,
  projectAnomaly,
  projectAnomalyStats,
  projectTemplateVersion,
  projectTemplateAnalysis,
  projectMonthlyReport,
} from './ai-projections.js';
import {
  ChurnRiskSchema,
  BestSendTimeSchema,
  CampaignBenchmarkSchema,
  AnomaliesSchema,
  TemplateHistorySchema,
  MonthlyReportSchema,
  CHURN_LIST_DEFAULT,
  ANOMALY_LIST_MAX,
  type SendTimeView,
  type BenchmarkView,
  type AnomalyView,
  type TemplateHistoryView,
} from '../schemas/ai-analytics.js';

const ANOMALY_DEFAULT_LIMIT = 20;
const VERSIONS_MAX = 50;

/** Oldest month `nevent_monthly_report` accepts, counted back from the current month. */
export const MONTHLY_REPORT_MAX_AGE_MONTHS = 24;

/** Current year and month in Europe/Madrid (the time zone the platform reports in). */
function currentMadridMonth(now: Date = new Date()): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit' }).formatToParts(now);
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: pick('year'), month: pick('month') };
}

/**
 * Refuse a month that is in the future or older than {@link MONTHLY_REPORT_MAX_AGE_MONTHS} months (Europe/Madrid),
 * before any request: on a cache miss nev-api starts a BigQuery + LLM generation for that month.
 *
 * @returns an error envelope, or `null` when the month is inside the window.
 */
export function checkMonthlyReportWindow(year: number, month: number, now: Date = new Date()) {
  const current = currentMadridMonth(now);
  const age = (current.year * 12 + current.month) - (year * 12 + month);
  if (age < 0) {
    return invalidRequest(`${year}-${String(month).padStart(2, '0')} is in the future (current month: ${current.year}-${String(current.month).padStart(2, '0')}). Nothing was requested.`, 'future_month', 'month');
  }
  if (age > MONTHLY_REPORT_MAX_AGE_MONTHS) {
    return invalidRequest(`${year}-${String(month).padStart(2, '0')} is older than ${MONTHLY_REPORT_MAX_AGE_MONTHS} months; reports are available for the last ${MONTHLY_REPORT_MAX_AGE_MONTHS} months only. Nothing was requested.`, 'month_too_old', 'month');
  }
  return null;
}

/**
 * Register the AI and advanced analytics read tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerAiAnalyticsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // 1. Churn risk
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_churn_risk',
    'Read which contacts are most likely to stop engaging (churn risk), from the predictions Nevent already computed: counts per risk level (CRITICAL, HIGH), how often each reason appears (days since last open, falling open rate, bounces, unsubscribe intent, send frequency) and the score distribution, ready to chart. Admin / Owner sessions also get the highest-risk contacts (contact id, score, reasons) to look up with nevent_get_contact; restricted sessions (the support assistant, read-only connections) get the counts only. The predictions come from a nightly job (at most 1000 contacts per organization, valid 7 days), so an empty answer is normal for a new or small organization; this tool never computes new ones. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: riesgo de fuga, abandono, bajas, contactos en riesgo, churn, fans que se enfrían (Audiencia).',
    ChurnRiskSchema,
    { title: 'Churn risk', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_churn_risk');
      if (denied) return err(denied);
      try {
        const all = asArray(await api.nevApi('/ai/predictive/churn/high-risk'));
        const list = params.risk_level ? all.filter((p) => asRecord(p)['riskLevel'] === params.risk_level) : all;
        const masked = shouldMaskPersonalData();
        const limit = params.limit ?? CHURN_LIST_DEFAULT;
        const sorted = [...list].sort((a, b) => (Number(asRecord(b)['riskScore']) || 0) - (Number(asRecord(a)['riskScore']) || 0));
        return ok({
          total_at_risk: list.length,
          ...summarizeChurn(all),
          ...(masked
            ? { contacts_hidden: true, note: 'Contact ids are not shown in this session; only the counts.' }
            : {
                top_contacts: sorted.slice(0, limit).map(projectChurnUser),
                ...(list.length > limit ? { truncated: true, note: `Showing the ${limit} highest scores of ${list.length}.` } : {}),
              }),
          ...(all.length === 0
            ? { note: 'No stored predictions: the nightly job has not scored contacts for this organization (or the last ones expired). Nothing is computed on demand.' }
            : {}),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // 2. Best send time
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_best_send_time',
    'Read the best moment to send an e-mail campaign according to how the organization\'s own campaigns of the last 90 days were opened. view "recommendation" (default): day of week, hour, time zone, confidence (0 to 1, more campaigns in that slot = higher) and the open rate of that slot; when confidence is 0 there was no campaign data and the answer is a generic default (Tuesday 10:00), which must be presented as a default, not as a finding. view "breakdown": average open rate for each hour of the day and each day of the week (two series to chart; hours or days with no campaign are absent, not zero). Open rates are the share of sent e-mails that were opened. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: mejor hora de envío, mejor día para enviar, horario óptimo, cuándo enviar la campaña (Campañas > Estrategia).',
    BestSendTimeSchema,
    { title: 'Best send time', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_best_send_time');
      if (denied) return err(denied);
      const view: SendTimeView = params.view ?? 'recommendation';
      try {
        if (view === 'breakdown') {
          return ok({ view, period: 'last 90 days', ...projectSendTimeBreakdown(await api.nevApi('/ai/strategy/send-time/analysis')) });
        }
        const rec = projectSendTime(await api.nevApi('/ai/strategy/send-time'));
        return ok({
          view,
          period: 'last 90 days',
          ...rec,
          ...(rec['based_on_data'] === false
            ? { note: 'No campaigns were sent in the last 90 days, so this is the generic default (Tuesday 10:00), not a result for this organization.' }
            : {}),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // 3. Campaign benchmark
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_campaign_benchmark',
    'Compare campaign results. view "benchmark" (default): the organization\'s average open, click, click-to-open and bounce rates over the last 90 days (percentages, with a one-bar-per-metric series). view "pulse" (needs campaign_id): one sent campaign: its counts and rates, a health score and level, how it compares with the organization average (above / below, percentile) and with the median of all Nevent organizations, its anomalies and the insights Nevent already stored for it. It reads what is stored; it does not run a new AI analysis. The commerce figures are not included. Scoped to the active tenant by the session JWT (a campaign of another organization answers not found). Requires the Admin or Owner role. Also known as: benchmark, comparativa, rendimiento de la campaña, salud de la campaña, cómo ha ido la campaña frente a la media, tasa de apertura (Campañas > Analytics).',
    CampaignBenchmarkSchema,
    { title: 'Campaign benchmark', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_campaign_benchmark');
      if (denied) return err(denied);
      const view: BenchmarkView = params.view ?? 'benchmark';
      const misplaced = rejectInapplicableParams(params, view, { benchmark: [], pulse: ['campaign_id'] }, ['campaign_id']);
      if (misplaced) return err(misplaced);
      if (view === 'pulse' && params.campaign_id === undefined) {
        return err(invalidRequest('View "pulse" needs campaign_id (from nevent_list_campaigns).', 'campaign_id_required', 'campaign_id'));
      }
      try {
        if (view === 'pulse') {
          return ok({ view, ...projectPulse(await api.nevApi(`/campaign-analytics/${encodeURIComponent(params.campaign_id!)}/pulse`)) });
        }
        return ok({ view, ...projectBenchmark(await api.nevApi('/campaign-analytics/benchmark')) });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // 4. Anomalies
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_anomalies',
    'Read the anomalies Nevent detected on campaigns: a metric (open rate, click rate, bounces...) that moved far from what is normal for the organization, with the expected and actual value, the deviation and a severity (LOW, MEDIUM, HIGH, CRITICAL). view "list" (default): unresolved ones, newest first. view "stats": how many per severity (series to chart). view "campaign" (needs campaign_id): every anomaly of one campaign. view "severity" (needs severity): unresolved ones of that severity. Read-only: marking an anomaly as resolved is done in the Nevent admin panel. Anomalies appear after a campaign has been analyzed, so a campaign with none may simply not have been analyzed yet. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: anomalías, alertas de campaña, picos y caídas, rendimiento inusual, alertas de rendimiento (Campañas > Analytics).',
    AnomaliesSchema,
    { title: 'Campaign anomalies', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_anomalies');
      if (denied) return err(denied);
      const view: AnomalyView = params.view ?? 'list';
      const misplaced = rejectInapplicableParams(
        params,
        view,
        { list: ['limit'], stats: [], campaign: ['campaign_id', 'limit'], severity: ['severity', 'limit'] },
        ['campaign_id', 'severity', 'limit']
      );
      if (misplaced) return err(misplaced);
      if (view === 'campaign' && params.campaign_id === undefined) {
        return err(invalidRequest('View "campaign" needs campaign_id.', 'campaign_id_required', 'campaign_id'));
      }
      if (view === 'severity' && params.severity === undefined) {
        return err(invalidRequest('View "severity" needs severity (LOW, MEDIUM, HIGH or CRITICAL).', 'severity_required', 'severity'));
      }
      try {
        if (view === 'stats') return ok({ view, ...projectAnomalyStats(await api.nevApi('/ai/anomalies/stats')) });
        const path =
          view === 'campaign'
            ? `/ai/anomalies/campaign/${encodeURIComponent(params.campaign_id!)}`
            : view === 'severity'
              ? `/ai/anomalies/severity/${encodeURIComponent(params.severity!)}`
              : '/ai/anomalies';
        // nev-api does not order the campaign and severity lists: newest first here, so the cut keeps the latest.
        const list = asArray(await api.nevApi(path)).sort((a, b) => String(asRecord(b)['detectedAt'] ?? '').localeCompare(String(asRecord(a)['detectedAt'] ?? '')));
        const limit = Math.min(params.limit ?? ANOMALY_DEFAULT_LIMIT, ANOMALY_LIST_MAX);
        return ok({
          view,
          anomalies: list.slice(0, limit).map(projectAnomaly),
          total: list.length,
          ...(list.length > limit ? { truncated: true, note: `Showing the first ${limit} of ${list.length}.` } : {}),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // 5. Template history
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_template_history',
    'Read the history of one e-mail template: view "versions" (default): every saved version, newest first, with date, author, format, and the first campaign that used it (the HTML is not returned: use nevent_get_template for the current content). view "analyses": the quality analyses Nevent already stored for the template, newest first, with overall, responsive, accessibility, brand, call-to-action and deliverability scores (a series to chart) and the number of passed and failed checks. view "latest_analysis": the most recent one with its recommended actions, failed checks and issues. This tool never runs a new analysis (that spends AI quota): it is started from the template editor in the Nevent admin panel. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: historial de versiones, análisis de plantilla, puntuación de la plantilla, calidad del email, revisión de la plantilla (Contenido > Plantillas).',
    TemplateHistorySchema,
    { title: 'Template history', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_template_history');
      if (denied) return err(denied);
      const view: TemplateHistoryView = params.view ?? 'versions';
      const misplaced = rejectInapplicableParams(params, view, { versions: [], analyses: ['page', 'page_size'], latest_analysis: [] }, ['page', 'page_size']);
      if (misplaced) return err(misplaced);
      const id = encodeURIComponent(params.template_id);
      try {
        if (view === 'versions') {
          const list = asArray(await api.nevApi(`/templates/${id}/versions`));
          return ok({
            view,
            template_id: params.template_id,
            versions: list.slice(0, VERSIONS_MAX).map(projectTemplateVersion),
            total: list.length,
            ...(list.length > VERSIONS_MAX ? { truncated: true, note: `Showing the newest ${VERSIONS_MAX} of ${list.length}.` } : {}),
          });
        }
        if (view === 'latest_analysis') {
          try {
            return ok({ view, template_id: params.template_id, analysis: projectTemplateAnalysis(await api.nevApi(`/templates/${id}/analyses/latest`), true) });
          } catch (caught) {
            if (caught instanceof NeventApiError && caught.neventError.type === 'not_found') {
              return ok({ view, template_id: params.template_id, analysis: null, note: 'No analysis is stored for this template (or the template was not found). An analysis is started from the template editor in the Nevent admin panel.' });
            }
            throw caught;
          }
        }
        const page = params.page ?? 0;
        const size = params.page_size ?? 10;
        const query: ReadParams = { page, size };
        const raw = asRecord(await api.nevApi(`/templates/${id}/analyses`, query));
        return ok({
          view,
          template_id: params.template_id,
          analyses: asArray(raw).map((a) => projectTemplateAnalysis(a, false)),
          page: typeof raw['number'] === 'number' ? raw['number'] : page,
          page_size: size,
          totalElements: raw['totalElements'],
          totalPages: raw['totalPages'],
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // 6. Monthly report
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_monthly_report',
    'Read the monthly campaign report of the organization for one month: revenue, campaigns sent, purchases influenced, ROI, health level and score, open / click / bounce / complaint rates, the comparison with the previous month and with benchmarks, the ranking of campaigns, ROI per campaign, segment analysis, detected problems, the written summary and recommendations, and the e-mail set-up checks. Aggregates only (campaign names, rates and amounts). If the report of that month is not stored yet, this call may START one background generation (data queries plus an AI-written summary, which costs Nevent resources): the tool answers status GENERATING; wait about a minute and call once more, and do not request many months in a loop. Only the last 24 months (not the future) are accepted. Not offered to the support assistant nor to read-only connections. The report is only available to organizations where Nevent enabled it (otherwise: not found). The PDF is not returned (no download link exists for it): tell the user to download it from the admin panel when has_pdf is true. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: informe mensual, informe de campañas del mes, resumen mensual, ROI del mes, cierre de mes (Campañas > Informes).',
    MonthlyReportSchema,
    { title: 'Monthly report', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_monthly_report');
      if (denied) return err(denied);
      // Before any request: a cache miss starts a BigQuery + LLM generation on the platform.
      const outOfWindow = checkMonthlyReportWindow(params.year, params.month);
      if (outOfWindow) return err(outOfWindow);
      try {
        const raw = await api.nevApi('/campaign-reports/monthly', { year: params.year, month: params.month });
        const record = asRecord(raw);
        if (Object.keys(record).length === 0 || record['status'] === 'GENERATING') {
          return ok({
            year: params.year,
            month: params.month,
            status: 'GENERATING',
            note: 'The report is being generated and is not ready yet. Wait about a minute and ask once more; do not retry in a loop.',
          });
        }
        if (record['status'] === 'ERROR') {
          return err(
            invalidRequest(
              'The generation of this monthly report failed (la generación falló). Do not retry: tell the user to check the panel or contact support (no ha podido generarse; no reintentes, revisa el panel o contacta con soporte).',
              'monthly_report_failed'
            )
          );
        }
        return ok({ year: params.year, month: params.month, ...projectMonthlyReport({ ...record, year: params.year, month: params.month }) });
      } catch (caught) {
        if (caught instanceof NeventApiError && caught.neventError.type === 'not_found') {
          return err(
            invalidRequest(
              'The monthly report is not available: it is not enabled for this organization, or the month is not valid. Nothing was generated.',
              'monthly_report_unavailable'
            )
          );
        }
        return err(explainError(caught));
      }
    }
  );
}
