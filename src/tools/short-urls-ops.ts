/**
 * Short URL (Magic Link) tools added in coverage phase 5: validate a code, reconcile the click counts and delete.
 *
 * ## Verified against nev-api origin/development (ShortUrlAdminRestController, ADMIN/OWNER/SUPERADMIN, tenant from the JWT)
 *
 *  - `POST /validate?shortCode=`: only reads; `{available}`. Global across organizations (it discloses that a code exists elsewhere), no format check, and a
 *    deactivated link still holds its code (unique index), contrary to the OpenAPI text.
 *  - `GET /{code}/reconcile/stats` and `POST /{code}/reconcile`: **the backend does not check that the parent link belongs to the caller's organization**
 *    (security finding: any admin can read another organization's click totals by code). The tools therefore look the link up in the
 *    organization first (`GET /{code}/campaign-metrics?days=1&topN=1`, which checks tenant and isParent; the list cannot be used because its `search` does not match
 *    short codes and it leaves out system-managed links) and refuse a code that is not a parent link of this organization. Reconcile only overwrites the stored
 *    `click_count` with the real count (idempotent); `stats` covers the children only, `reconcile` also fixes the parent.
 *  - `DELETE /{id}`: a SOFT delete (`isActive=false`), 204. No cascade: the per-user links of a parent stay active. Links already shared (emails, QR codes) stop
 *    redirecting (inactive links are refused by `validateAndGetActiveShortUrl`; the redirect itself is not in nev-api). Reversible with `nevent_update_short_url`
 *    `isActive=true`. The short code is NOT freed. That is the same effect as `nevent_update_short_url` with `isActive=false`, which has no confirmation; this tool is
 *    the confirmed way (DELETE class, preview token) and follows the DELETE endpoint if Nevent ever makes it a hard delete.
 *
 * @module tools/short-urls-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import type { ShortUrlClient } from '../clients/short-url-client.js';
import { NeventApiError } from '../clients/base-client.js';
import { ok, err, toErrorEnvelope, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, invalidRequest, asRecord, pick, clip } from './read-support.js';
import { confirmationRequired, auditAction } from './ops-support.js';
import { confirmationIdentity, evaluateConfirmation, claimConfirmationToken, TOKEN_ALREADY_USED_MESSAGE, fingerprint } from './confirmation-token.js';
import { ShortUrlHealthSchema, ReconcileShortUrlSchema, DeleteShortUrlSchema } from '../schemas/short-urls-ops.js';

/**
 * Register the three short URL tools of phase 5.
 *
 * @param server         - The `McpServer` instance to register the tools on.
 * @param shortUrlClient - Pre-configured `ShortUrlClient` for nev-api.
 * @param dataClient     - The session's `DataClient` (confirmation identity).
 */
export function registerShortUrlOpsTools(server: McpServer, shortUrlClient: ShortUrlClient, dataClient: DataClient): void {
  /**
   * Whether `code` is a parent (campaign) link of THIS organization. The backend does not check it on reconcile.
   *
   * The organization's list is NOT a usable probe (verified on nev-api origin/development): `search` matches the title
   * and the destination URL only, never the short code, and the list without `search` leaves out system-managed links and
   * pages by creation date. `GET /{code}/campaign-metrics` checks exactly what is needed: the code exists (404), it belongs
   * to the caller's tenant and it is a parent (both IllegalArgumentException -> 400). `days=1` and `topN=1` keep it cheap.
   * Any other failure (401, 403, 5xx, timeout) is NOT a "not found": it propagates.
   */
  async function ownParent(code: string): Promise<boolean> {
    try {
      await shortUrlClient.getCampaignMetrics(code, 1, 1);
      return true;
    } catch (caught) {
      if (caught instanceof NeventApiError && (caught.neventError.type === 'not_found' || caught.neventError.type === 'invalid_request')) return false;
      throw caught;
    }
  }
  const notOwn = invalidRequest('That short code is not a campaign (parent) link of this organization. Find it with nevent_list_short_urls.', 'parent_link_not_found', 'short_code');

  server.tool(
    'nevent_short_url_health',
    'Two checks on Magic Links (enlaces mágicos / short URLs). view "code_available" (needs short_code): whether a short code is still free before creating a link with it; codes are unique across all of Nevent, and the code of a deleted link stays taken. view "reconcile_stats" (needs the short_code of a campaign\'s PARENT link): how many of its per-user links have a stored click count different from the real number of clicks, and the stored vs real totals, to know whether nevent_reconcile_short_url is needed. Read-only (the availability check is technically a POST but changes nothing). Only links of the organization can be checked. Needs the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: código corto disponible, enlace mágico, comprobar clics, conciliar clics, contadores de clics (Herramientas > Magic links).',
    ShortUrlHealthSchema,
    { title: 'Short URL health', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_short_url_health');
      if (denied) return err(denied);
      try {
        if (params.view === 'code_available') {
          return ok({ view: params.view, short_code: params.short_code, available: await shortUrlClient.isShortCodeAvailable(params.short_code) });
        }
        if (!(await ownParent(params.short_code))) return err(notOwn);
        const s = asRecord(await shortUrlClient.getReconcileStats(params.short_code));
        return ok({
          view: params.view,
          parent_short_code: params.short_code,
          child_links: s['totalUrls'],
          links_with_wrong_count: s['mismatches'],
          stored_clicks: s['totalStoredClicks'],
          real_clicks: s['totalActualClicks'],
          clicks_by_source: [{ label: 'stored', value: s['totalStoredClicks'] }, { label: 'real', value: s['totalActualClicks'] }],
          note: 'The figures cover the per-user links only; the parent link itself is corrected too when you reconcile.',
        });
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  server.tool(
    'nevent_reconcile_short_url',
    'Correct the click counters of a campaign\'s Magic Links: for the PARENT link (parent_short_code) and each of its per-user links, the stored click count is replaced with the real number of recorded clicks. It only fixes counters that are wrong; it changes no link, no destination and no click record, and repeating it is harmless. It runs one count per link on a single request, so it can take a while on a large campaign: check nevent_short_url_health (reconcile_stats) first and run it only when links_with_wrong_count is above 0. Only parent links of the organization are accepted. Needs the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: conciliar clics, corregir contadores, recalcular clics de un enlace mágico (Herramientas > Magic links).',
    ReconcileShortUrlSchema,
    { title: 'Reconcile short URL clicks', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_reconcile_short_url');
      if (denied) return err(denied);
      try {
        if (!(await ownParent(params.parent_short_code))) return err(notOwn);
        const result = asRecord(await shortUrlClient.reconcile(params.parent_short_code));
        auditAction('nevent_reconcile_short_url', { parentShortCode: params.parent_short_code, urlsFixed: result['urlsFixed'] });
        return ok({ done: true, parent_short_code: params.parent_short_code, links_fixed: result['urlsFixed'], message: result['message'] });
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  server.tool(
    'nevent_delete_short_url',
    'Delete (take offline) a Magic Link / short URL by id (field "id" of nevent_list_short_urls). Nevent DEACTIVATES it: it stops redirecting, so every place where it was already shared (e-mails, SMS, QR codes, posts) now leads nowhere; its click history is kept. Deleting a campaign\'s PARENT link does not deactivate its per-user links. The short code stays taken and the link can be reactivated with nevent_update_short_url (isActive=true). It is a two-step action: FIRST call without confirmed (nothing changes; returns the link, its clicks, whether it is a campaign parent and a confirmation_token), show it to the user, and only after they explicitly agree to take THIS link offline call again with the same parameters, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the link changed). Needs the Admin or Owner role. Not offered to the support assistant nor to read-only connections. Scoped to the active tenant by the session JWT. Also known as: borrar enlace mágico, eliminar enlace corto, desactivar enlace, quitar un Magic Link (Herramientas > Magic links).',
    DeleteShortUrlSchema,
    { title: 'Delete short URL', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (params) => {
      const denied = checkMode('nevent_delete_short_url');
      if (denied) return err(denied);
      try {
        const link = asRecord(await shortUrlClient.getShortUrl(params.id));
        // Do not rely on the backend alone to scope the id: the link must carry the tenant of this session.
        const { tenantId } = confirmationIdentity(dataClient);
        if (tenantId === '' || link['tenantId'] !== tenantId) {
          return err(invalidRequest('That short URL was not found in this organization. Find it with nevent_list_short_urls.', 'short_url_not_found', 'id'));
        }
        if (link['isActive'] === false) {
          return ok({ done: true, already_inactive: true, id: params.id, message: 'The link was already deactivated.' });
        }
        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_delete_short_url',
          params: { id: params.id },
          facts: { is_active: true, is_parent: link['isParent'] === true, user_links: link['userLinksCount'] ?? null, link: fingerprint({ shortCode: link['shortCode'], longUrl: link['longUrl'] }) },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'delete_short_url',
              'the link is DEACTIVATED: everywhere it was shared (e-mails, SMS, QR codes, posts) it stops redirecting. Clicks already recorded are kept; the short code stays taken; it can be reactivated with nevent_update_short_url (isActive=true).',
              { id: params.id, ...pick(link, ['shortCode', 'clickCount', 'isParent', 'userLinksCount', 'campaignName', 'title']), destination: clip(link['longUrl'], 200), short_url: link['shortUrl'] },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }
        if (!claimConfirmationToken(decision.token)) return err(invalidRequest(TOKEN_ALREADY_USED_MESSAGE, 'confirmation_already_used'));
        await shortUrlClient.deleteShortUrl(params.id);
        auditAction('nevent_delete_short_url', { id: params.id, shortCode: link['shortCode'] });
        return ok({ done: true, id: params.id, short_code: link['shortCode'], message: 'The link is deactivated. Reactivate it with nevent_update_short_url (isActive=true).' });
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );
}
