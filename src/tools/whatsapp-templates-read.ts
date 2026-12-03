/**
 * WhatsApp template read tool (coverage phase 3, READ).
 *
 *  1. nevent_list_whatsapp_templates — templates of the organization, one template in full, the ones
 *     that can be sent, and what Meta billed for the WhatsApp messages
 *
 * Creating, editing and deleting templates is `nevent_manage_whatsapp_template`, and sending one to Meta
 * for review is `nevent_submit_whatsapp_template` (whatsapp-templates-ops.ts). This file only imports the read client.
 *
 * ## Endpoints (nev-api, verified on origin/development)
 *
 * | view     | endpoint                                      | role check                                   |
 * |----------|-----------------------------------------------|----------------------------------------------|
 * | list     | GET /admin/whatsapp/templates/filter          | class-level ADMIN / OWNER / SUPERADMIN; tenant from the JWT |
 * | approved | GET /admin/whatsapp/templates/approved        | same                                         |
 * | get      | GET /admin/whatsapp/templates/{id}            | same; another tenant's template answers 404  |
 * | pricing  | GET /admin/whatsapp/config/pricing-analytics  | same; fetched from Meta for the tenant's WABA (502 when Meta fails) |
 *
 * ## Not exposed
 *
 * `POST /admin/whatsapp/templates/{id}/preview` resolves the merge tags with a sample CONTACT and answers
 * that contact's name and e-mail. Without a contact it returns the template text unchanged, which `get`
 * already gives, so the preview is not offered. The business phone number is never returned from pricing.
 *
 * @module tools/whatsapp-templates-read
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asRecord, asArray } from './read-support.js';
import { projectTemplateRow, projectTemplateDetail, projectPricing } from './channel-projections.js';
import {
  ListWhatsAppTemplatesSchema,
  WHATSAPP_LIST_DEFAULT_SIZE,
  WHATSAPP_PRICING_MAX_DAYS,
  type WhatsAppTemplateView,
} from '../schemas/whatsapp.js';

const DAY_MS = 86_400_000;

/** Params each view accepts besides `view`. */
const VIEW_PARAMS: Readonly<Record<WhatsAppTemplateView, readonly string[]>> = {
  list: ['status', 'category', 'quality_score', 'language', 'q', 'page', 'page_size'],
  approved: ['q', 'page', 'page_size'],
  get: ['template_id'],
  pricing: ['start_date', 'end_date', 'granularity', 'dimensions', 'pricing_categories', 'country_codes'],
};

const VIEW_PARAM_NAMES = [...new Set(Object.values(VIEW_PARAMS).flat())];

/** `YYYY-MM-DD` to Unix seconds (UTC), at the start or the end of that day. */
function epochSeconds(day: string, edge: 'start' | 'end'): number {
  return Math.floor(Date.parse(edge === 'start' ? `${day}T00:00:00Z` : `${day}T23:59:59Z`) / 1000);
}

/** A page of templates, projected. */
function projectPage(raw: unknown, page: number, size: number): Record<string, unknown> {
  const paged = asRecord(raw);
  return {
    templates: asArray(raw).map(projectTemplateRow),
    page: typeof paged['number'] === 'number' ? paged['number'] : page,
    page_size: size,
    totalElements: paged['totalElements'],
    totalPages: paged['totalPages'],
  };
}

/**
 * Register the WhatsApp template read tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerWhatsAppTemplateReadTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_list_whatsapp_templates',
    'Read the WhatsApp message templates of the organization and what WhatsApp costs. view "list" (default): the templates with their state (DRAFT, PENDING Meta review, APPROVED, REJECTED, PAUSED...), category, language and quality rating, filterable. view "approved": only the templates that can be sent in a campaign right now. view "get": one template in full (text, header, footer, buttons, variables, rejection reason). view "pricing": what Meta billed for the WhatsApp messages between two dates (messages and cost per day or month, by category, country or type; the cost is in the WhatsApp account\'s billing currency, and each message of a MARKETING template costs more than a UTILITY one). Only a template that is APPROVED can be used in a WhatsApp campaign. To create or edit a template use nevent_manage_whatsapp_template; to send it to Meta use nevent_submit_whatsapp_template. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: plantillas de WhatsApp, plantillas aprobadas por Meta, coste de WhatsApp, gasto en mensajes de WhatsApp (Comunicaciones > WhatsApp > Plantillas).',
    ListWhatsAppTemplatesSchema,
    { title: 'List WhatsApp templates', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_whatsapp_templates');
      if (denied) return err(denied);

      const view: WhatsAppTemplateView = params.view ?? 'list';
      const misplaced = rejectInapplicableParams(params, view, VIEW_PARAMS, VIEW_PARAM_NAMES);
      if (misplaced) return err(misplaced);

      try {
        const size = params.page_size ?? WHATSAPP_LIST_DEFAULT_SIZE;
        const page = params.page ?? 0;

        switch (view) {
          case 'list': {
            const query: ReadParams = {
              page,
              size,
              q: params.q,
              status: params.status?.join(','),
              category: params.category?.join(','),
              qualityScore: params.quality_score?.join(','),
              language: params.language?.join(','),
            };
            return ok({ view, ...projectPage(await api.nevApi('/admin/whatsapp/templates/filter', query), page, size) });
          }
          case 'approved': {
            const query: ReadParams = { page, size, q: params.q };
            return ok({ view, ...projectPage(await api.nevApi('/admin/whatsapp/templates/approved', query), page, size) });
          }
          case 'get': {
            if (params.template_id === undefined) {
              return err(invalidRequest('View "get" needs template_id (from view "list").', 'template_id_required', 'template_id'));
            }
            const raw = await api.nevApi(`/admin/whatsapp/templates/${encodeURIComponent(params.template_id)}`);
            return ok({ view, template: projectTemplateDetail(raw) });
          }
          case 'pricing': {
            if (params.start_date === undefined || params.end_date === undefined) {
              return err(invalidRequest('View "pricing" needs start_date and end_date (YYYY-MM-DD).', 'period_required', 'start_date'));
            }
            const start = epochSeconds(params.start_date, 'start');
            const end = epochSeconds(params.end_date, 'end');
            if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
              return err(invalidRequest('end_date must be a real date on or after start_date.', 'invalid_period', 'end_date'));
            }
            if (Math.round((Date.parse(params.end_date) - Date.parse(params.start_date)) / DAY_MS) > WHATSAPP_PRICING_MAX_DAYS) {
              return err(invalidRequest(`The period is at most ${WHATSAPP_PRICING_MAX_DAYS} days.`, 'period_too_long', 'end_date'));
            }
            const query: ReadParams = {
              start,
              end,
              granularity: params.granularity ?? 'DAILY',
              dimensions: params.dimensions?.join(','),
              pricingCategories: params.pricing_categories?.join(','),
              countryCodes: params.country_codes?.join(','),
            };
            const raw = await api.nevApi('/admin/whatsapp/config/pricing-analytics', query);
            return ok({
              view,
              period: { start_date: params.start_date, end_date: params.end_date, granularity: query['granularity'] },
              ...projectPricing(raw),
              note: 'Figures reported by Meta for the WhatsApp Business account; the last days can still change.',
            });
          }
        }
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
