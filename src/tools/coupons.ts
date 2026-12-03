/**
 * Coupon read tool of coverage phase 2 (READ).
 *
 *  1. nevent_list_coupons — the coupons of one event, or a spreadsheet export of them
 *
 * Creating coupons is `nevent_create_coupons` (event-ops.ts). This file only imports the read client.
 *
 * ## Endpoints (nev-api EventRestController / EventFacade, verified on origin/development)
 *
 * | view   | endpoint                                      | notes |
 * |--------|-----------------------------------------------|-------|
 * | list   | GET /events/{id}/coupons/paginated            | tenant hierarchy scope; sort field is an allow-list here |
 * | export | GET /events/{id}/coupons/export               | builds an XLSX in S3 and answers a temporary signed URL; audited by nev-api as READ; 409 `events_coupons_export_empty` when there are none |
 *
 * @module tools/coupons
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, rejectInapplicableParams, asRecord, asArray } from './read-support.js';
import { projectCoupon } from './ops-support.js';
import {
  ListCouponsSchema,
  LIST_COUPONS_DEFAULT_SIZE,
  type ListCouponsView,
} from '../schemas/event-ops.js';

/**
 * Register the coupon read tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerCouponReadTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_list_coupons',
    'List the discount coupons of ONE event. list (default): code, name, discount type and value (percentage, or whole euros for fixed), uses limit (0 = unlimited), times used, restrictions and creation date, one page at a time (sort by created date, uses, code, name or limit). export: builds the spreadsheet of all the coupons and returns a temporary download link for the user to open in a browser (the file is not read here; an event with no coupons answers a clear conflict). To create coupons use nevent_create_coupons. Scoped to the active tenant (and its sub-organizations) by the session JWT. Requires the Admin or Owner role. Also known as: cupones, códigos de descuento, códigos promo, usos de un cupón (Contenido > Experiencias > Cupones).',
    ListCouponsSchema,
    { title: 'List coupons', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_coupons');
      if (denied) return err(denied);

      const view: ListCouponsView = params.view ?? 'list';
      const rejected = rejectInapplicableParams(
        params as Record<string, unknown>,
        view,
        { list: ['page', 'page_size', 'sort_by', 'sort_dir'], export: [] },
        ['page', 'page_size', 'sort_by', 'sort_dir']
      );
      if (rejected) return err(rejected);

      const id = params.event_id;
      try {
        if (view === 'export') {
          const raw = asRecord(await api.nevApi(`/events/${id}/coupons/export`));
          return ok({
            view,
            event_id: id,
            download_url: raw['url'],
            note: 'Temporary link to an Excel file. Give it to the user to open in a browser; do not try to fetch it.',
          });
        }
        const size = params.page_size ?? LIST_COUPONS_DEFAULT_SIZE;
        const page = params.page ?? 0;
        const query: ReadParams = {
          page,
          size,
          sortBy: params.sort_by ?? 'createdAt',
          sortDir: params.sort_dir ?? 'desc',
        };
        const raw = asRecord(await api.nevApi(`/events/${id}/coupons/paginated`, query));
        return ok({
          view,
          event_id: id,
          coupons: asArray(raw).map(projectCoupon),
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
}
