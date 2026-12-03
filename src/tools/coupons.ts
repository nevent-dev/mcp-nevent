/**
 * Coupon read tools of coverage phase 2 (READ).
 *
 *  1. nevent_list_coupons   — the coupons of one event, one page at a time
 *  2. nevent_export_coupons — spreadsheet of all the coupons of one event (temporary download link)
 *
 * Creating coupons is `nevent_create_coupons` (event-ops.ts). This file only imports the read client.
 *
 * ## Why the export is its own tool (decision 2026-12-03)
 *
 * The export builds an XLSX in S3 and hands out a signed URL, so it is not offered to the support bot
 * (bearer-passthrough, nev-helpbot) nor to read-only OAuth clients. Both restrictions are tool allowlists
 * applied when the session registers its tools (`toolFilter`); a handler cannot tell which kind of session
 * it runs in. A separate tool is therefore hidden by the filters themselves (`nevent_export_coupons` is in
 * `EXCLUDED_TOOLS_BEARER_PASSTHROUGH` and `EXCLUDED_TOOLS_READONLY_CLIENT`), fail-closed, while the normal
 * listing stays available to them. Admin / Owner sessions get both.
 *
 * ## Endpoints (nev-api EventRestController / EventFacade, verified on origin/development)
 *
 * | tool   | endpoint                                      | notes |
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
import { READ_ONLY_ANNOTATIONS, explainError, asRecord, asArray } from './read-support.js';
import { projectCoupon } from './ops-support.js';
import { ListCouponsSchema, ExportCouponsSchema, LIST_COUPONS_DEFAULT_SIZE } from '../schemas/event-ops.js';

/** Shown to the user when a session does not have `nevent_export_coupons` (support bot, read-only clients). */
export const COUPON_EXPORT_UNAVAILABLE_MESSAGE =
  'La exportación de cupones solo está disponible para administradores desde el panel o con Claude/ChatGPT conectados con su cuenta.';

/**
 * Register the coupon read tools (list, and the export that restricted sessions never get).
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerCouponReadTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_list_coupons',
    'List the discount coupons of ONE event: code, name, discount type and value (percentage, or whole euros for fixed), uses limit (0 = unlimited), times used, restrictions and creation date, one page at a time (sort by created date, uses, code, name or limit). The spreadsheet of all the coupons is nevent_export_coupons; when that tool is not available in this session, tell the user: "' + COUPON_EXPORT_UNAVAILABLE_MESSAGE + '" To create coupons use nevent_create_coupons. Scoped to the active tenant (and its sub-organizations) by the session JWT. Requires the Admin or Owner role. Also known as: cupones, códigos de descuento, códigos promo, usos de un cupón (Contenido > Experiencias > Cupones).',
    ListCouponsSchema,
    { title: 'List coupons', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_coupons');
      if (denied) return err(denied);

      const id = params.event_id;
      try {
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
          view: 'list',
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

  server.tool(
    'nevent_export_coupons',
    'Build the spreadsheet (Excel) of ALL the coupons of ONE event and return a temporary download link for the user to open in a browser (the file is not read here; an event with no coupons answers a clear conflict). Not available to the support assistant nor to read-only connections: only administrators, from the panel or with Claude/ChatGPT connected with their own account. To read the coupons here use nevent_list_coupons. Scoped to the active tenant (and its sub-organizations) by the session JWT. Requires the Admin or Owner role. Also known as: exportar cupones, descargar cupones, Excel de cupones (Contenido > Experiencias > Cupones).',
    ExportCouponsSchema,
    { title: 'Export coupons', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_export_coupons');
      if (denied) return err(denied);

      const id = params.event_id;
      try {
        const raw = asRecord(await api.nevApi(`/events/${id}/coupons/export`));
        return ok({
          view: 'export',
          event_id: id,
          download_url: raw['url'],
          note: 'Temporary link to an Excel file. Give it to the user to open in a browser; do not try to fetch it.',
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
