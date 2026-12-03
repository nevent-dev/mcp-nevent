/**
 * Sales and editions read tools (READ).
 *
 *  1. nevent_list_sales     — nev-api GET /purchases/admin (paged list, keyset cursors, includes store
 *                             orders) and GET /purchases/admin/{id} (detail of one sale)
 *  2. nevent_list_editions  — nev-api GET /editions, /editions/{id}, /editions/{id}/history
 *
 * ## Why /purchases/admin/{id} and not /purchases/{id}/full
 *
 * `/purchases/{id}` and `/purchases/{id}/full` only return purchases of the AUTHENTICATED user
 * (they are fan-side endpoints). The admin detail (`PurchaseAdminDetailDTO`) is the one an
 * ADMIN / OWNER / SUPERADMIN can read for any purchase of the tenant.
 *
 * ## Pagination
 *
 * The list is paged with numbered pages up to `offsetLimit` and keyset cursors beyond it
 * (`cursors.next` / `cursors.prev`, or `edge=last`). `totalMode` says whether `totalElements` is
 * EXACT, a LOWER_BOUND or UNKNOWN (not counted when a cursor is used).
 *
 * ## Personal data
 *
 * List rows and the detail carry the buyer's name and email (needed to find a sale). Billing
 * address, payment ids and free-text notes of the detail are left out.
 *
 * @module tools/sales
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import {
  READ_ONLY_ANNOTATIONS,
  explainError,
  invalidRequest,
  asRecord,
  asArray,
  pick,
  capList,
  toInstant,
} from './read-support.js';
import {
  ListSalesSchema,
  ListEditionsSchema,
  LIST_SALES_DEFAULT_SIZE,
  LIST_EDITIONS_DEFAULT_SIZE,
} from '../schemas/events.js';

const SALE_ROW_FIELDS = [
  'id',
  'tenantId',
  'userId',
  'userEmail',
  'userName',
  'eventId',
  'eventName',
  'purchasedAt',
  'state',
  'status',
  'type',
  'recordNature',
  'totalPrice',
  'currency',
  'amountStatus',
  'ticketCount',
  'productCount',
  'experienceCount',
  'couponCode',
  'affiliateCode',
  'externalReference',
  'providerId',
  'intentStage',
  'orderName',
  'shopName',
  'shopDomain',
  'cancelledAt',
  'refundedCents',
] as const;

/** Detail fields kept; billingAddress, paymentId and notes are deliberately not. */
const SALE_DETAIL_FIELDS = [
  'id',
  'purchaseCode',
  'externalReference',
  'providerId',
  'status',
  'statusCode',
  'purchasedAt',
  'completedAt',
  'cancelledAt',
  'refundedAt',
  'totalAmount',
  'subtotalAmount',
  'taxAmount',
  'feeAmount',
  'discountAmount',
  'refundedAmount',
  'shippingAmount',
  'currency',
  'amountStatus',
  'paymentMethod',
  'paymentGateway',
  'paymentProviderName',
  'paymentStatus',
  'promoCode',
  'deliveryMethod',
  'recordNature',
  'checkout',
  'purchaseIntent',
] as const;

const DETAIL_LIST_CAP = 50;

const EDITION_MEMBER_FIELDS = [
  'id',
  'memberType',
  'role',
  'status',
  'current',
  'restricted',
  'eventId',
  'eventName',
  'sourceName',
  'providerId',
  'validFrom',
  'validUntil',
] as const;

/** Money figures are minor units (hundredths) as stored; say so wherever amounts are returned. */
const AMOUNTS_NOTE = 'Amounts are in minor units (cents) of the row currency, as stored; they are not summed across currencies.';

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

function projectSaleRow(raw: unknown): Record<string, unknown> {
  const out = pick(raw, SALE_ROW_FIELDS);
  const provider = asRecord(asRecord(raw)['provider']);
  if (provider['name'] !== undefined) out['provider'] = pick(provider, ['name', 'type']);
  return out;
}

/** Detail of one sale: the allow-listed fields plus buyer, event, provider and capped lines. */
export function projectSaleDetail(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const out = pick(record, SALE_DETAIL_FIELDS);
  out['buyer'] = pick(record['user'], ['id', 'email', 'firstName', 'lastName', 'phone']);
  out['event'] = pick(record['event'], ['id', 'name', 'date', 'venue', 'city']);
  out['provider'] = pick(record['provider'], ['id', 'name', 'type']);
  out['tickets'] = capList(asArray(record['tickets']), DETAIL_LIST_CAP, (t) =>
    pick(t, ['id', 'code', 'experienceName', 'price', 'status'])
  );
  out['items'] = capList(asArray(record['items']), DETAIL_LIST_CAP, (i) =>
    pick(i, ['id', 'name', 'quantity', 'unitPrice', 'totalPrice'])
  );
  out['statusHistory'] = capList(asArray(record['statusHistory']), DETAIL_LIST_CAP, (h) =>
    pick(h, ['status', 'timestamp', 'noteCode'])
  );
  if (record['shopOrder'] !== undefined) {
    out['shopOrder'] = pick(record['shopOrder'], ['orderName', 'shopName', 'shopDomain', 'refundedCents', 'cancelledAt']);
  }
  return out;
}

function projectEditionMember(raw: unknown): Record<string, unknown> {
  return pick(raw, EDITION_MEMBER_FIELDS);
}

/** Paged envelope of nev-api (`PagedResponse`) → compact result with the rows projected by `project`. */
function pagedResult(
  raw: unknown,
  rowsKey: string,
  project: (row: unknown) => unknown,
  fallbackPage: number,
  pageSize: number
): Record<string, unknown> {
  const paged = asRecord(raw);
  return {
    [rowsKey]: asArray(raw).map(project),
    page: typeof paged['number'] === 'number' ? paged['number'] : fallbackPage,
    page_size: pageSize,
    totalElements: paged['totalElements'],
    totalPages: paged['totalPages'],
    ...(paged['totalMode'] !== undefined ? { totalMode: paged['totalMode'] } : {}),
    ...(paged['cursors'] !== undefined ? { cursors: paged['cursors'] } : {}),
    ...(paged['offsetLimit'] !== undefined ? { offsetLimit: paged['offsetLimit'] } : {}),
  };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register `nevent_list_sales` and `nevent_list_editions`.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerSalesTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_list_sales
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_list_sales',
    'List the sales (purchases) of the active tenant and its sub-organizations, newest first, or read ONE sale. Covers ticket sales, cashless and store orders (Shopify). Filter by search (buyer email or name, purchase id, provider reference, store order #), states (SUCCEEDED / COMPLETE are paid; REFUNDED, FAILED, PENDING, PENDING_APPROVAL are not collected revenue), type (tickets | cashless | shop), event_id, from / to, min / max amount. Returns { sales, page, page_size, totalElements, totalPages, totalMode, cursors, offsetLimit }: each row has id, buyer name and email, event, purchasedAt, state, status, type, totalPrice (minor units / cents), currency, ticketCount, productCount, couponCode, provider and, for store orders, orderName and refundedCents. totalMode says whether totalElements is EXACT, a LOWER_BOUND or UNKNOWN. Page with page while it is below offsetLimit, then with cursor = cursors.next. Pass purchase_id (from a row) for the detail: buyer, event, amounts, tickets, items and status history. Amounts are never summed across currencies; for totals and trends use nevent_event_sales_provenance or nevent_analytics_query. Rows carry personal data: ask for the smallest page that answers. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: ventas, compras, pedidos, transacciones (Contenido > Ventas).',
    ListSalesSchema,
    { title: 'List sales', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_sales');
      if (denied) return err(denied);

      try {
        if (params.purchase_id !== undefined) {
          const others = Object.entries(params).filter(([k, v]) => k !== 'purchase_id' && v !== undefined);
          if (others.length > 0) {
            return err(
              invalidRequest(
                `purchase_id reads one sale and takes no other filter (got ${others.map(([k]) => k).join(', ')}).`,
                'param_not_applicable',
                others[0]![0]
              )
            );
          }
          const detail = await api.nevApi(`/purchases/admin/${encodeURIComponent(params.purchase_id)}`);
          return ok({ purchase: projectSaleDetail(detail), note: AMOUNTS_NOTE });
        }

        if (
          params.from !== undefined &&
          params.to !== undefined &&
          Date.parse(toInstant(params.from, 'start')) > Date.parse(toInstant(params.to, 'end'))
        ) {
          return err(invalidRequest('from must not be after to.', 'invalid_range', 'from'));
        }
        if (
          params.min_amount_cents !== undefined &&
          params.max_amount_cents !== undefined &&
          params.min_amount_cents > params.max_amount_cents
        ) {
          return err(invalidRequest('min_amount_cents must not exceed max_amount_cents.', 'invalid_range', 'min_amount_cents'));
        }

        const size = params.page_size ?? LIST_SALES_DEFAULT_SIZE;
        const query: ReadParams = { size };
        if (params.cursor === undefined && params.edge === undefined) query['page'] = params.page ?? 0;
        if (params.sort_by !== undefined) query['sortBy'] = params.sort_by;
        if (params.sort_dir !== undefined) query['sortDir'] = params.sort_dir;
        if (params.search !== undefined) query['searchTerm'] = params.search;
        if (params.states !== undefined) query['states'] = params.states.join(',');
        if (params.type !== undefined) query['type'] = params.type;
        if (params.from !== undefined) query['startDate'] = toInstant(params.from, 'start');
        if (params.to !== undefined) query['endDate'] = toInstant(params.to, 'end');
        if (params.min_amount_cents !== undefined) query['minAmount'] = params.min_amount_cents;
        if (params.max_amount_cents !== undefined) query['maxAmount'] = params.max_amount_cents;
        if (params.event_id !== undefined) query['eventId'] = params.event_id;
        if (params.cursor !== undefined) query['cursor'] = params.cursor;
        if (params.edge !== undefined) query['edge'] = params.edge;

        const raw = await api.nevApi('/purchases/admin', query);
        return ok({ ...pagedResult(raw, 'sales', projectSaleRow, params.page ?? 0, size), note: AMOUNTS_NOTE });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_list_editions
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_list_editions',
    'List the editions of the accessible organizations, or read ONE edition. An edition groups the events that are the same celebration across ticketing providers, complements and cashless (for example the 2026 edition of a festival). Without edition_id: the paged list { editions: [{ id, tenantId, name, revision }], page, totalElements, totalPages }, optionally filtered by q (name contains text, ignoring case and accents). With edition_id: the edition with its current events (member role ADMISSION | COMPLEMENT | CASHLESS | REGISTRATION, status PENDING | CONFIRMED | CONFLICT | REVOKED, event name and id) — members outside your scope are restricted; view=history gives every revision of those links, oldest first. Use the event ids to continue with nevent_get_event. Scoped to the organizations the session can access. Also known as: ediciones, edición de un festival (Contenido > Ediciones).',
    ListEditionsSchema,
    { title: 'List editions', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_editions');
      if (denied) return err(denied);

      try {
        const size = params.page_size ?? LIST_EDITIONS_DEFAULT_SIZE;

        if (params.edition_id === undefined) {
          const stray = (['view'] as const).find((name) => params[name] !== undefined);
          if (stray !== undefined) {
            return err(invalidRequest(`"${stray}" needs edition_id.`, 'edition_id_required', 'edition_id'));
          }
          const query: ReadParams = { page: params.page ?? 0, size };
          if (params.q !== undefined) query['q'] = params.q;
          const raw = await api.nevApi('/editions', query);
          return ok(pagedResult(raw, 'editions', (e) => pick(e, ['id', 'tenantId', 'name', 'revision']), params.page ?? 0, size));
        }

        if (params.q !== undefined) {
          return err(invalidRequest('q only filters the list; it does not apply with edition_id.', 'param_not_applicable', 'q'));
        }
        const id = encodeURIComponent(params.edition_id);
        const view = params.view ?? 'detail';

        if (view === 'history') {
          const raw = await api.nevApi(`/editions/${id}/history`, { page: params.page ?? 0, size });
          return ok({ edition_id: params.edition_id, ...pagedResult(raw, 'revisions', projectEditionMember, params.page ?? 0, size) });
        }

        if (params.page !== undefined || params.page_size !== undefined) {
          return err(invalidRequest('page and page_size only apply to the list and to view "history".', 'param_not_applicable', 'page'));
        }
        const detail = asRecord(await api.nevApi(`/editions/${id}`));
        return ok({
          edition: pick(detail, ['id', 'tenantId', 'name', 'revision']),
          members: capList(asArray(detail['members']), 200, projectEditionMember),
          membersTruncated: detail['membersTruncated'] === true,
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
