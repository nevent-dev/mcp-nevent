/**
 * Paid media tools added in coverage phase 5 (the existing ones are in `paid-media.ts` and are not duplicated):
 *
 *  1. nevent_paid_roas            — READ: Meta conversions ROAS and the conversions connection status
 *  2. nevent_paid_audiences       — READ: segments synchronised as custom audiences, provider capability
 *  3. nevent_paid_organic         — READ: organic Facebook page data
 *  4. nevent_get_paid_ad_insights — READ: daily insights of one ad (the existing tools stop at campaign and ad group level)
 *
 *  5. nevent_sync_ad_audience     — DELETE: segment upload to Meta / Google / TikTok (in `paid-media-sync.ts`; nev-api's eligibility still uploads contacts unsubscribed from e-mail, see the coverage doc)
 *
 * ## Verified against nev-api origin/development (AdsController, class gate ADMIN/OWNER/SUPERADMIN + MODULE_ATTRIBUTION, tenant from the JWT)
 *
 *  - `GET /conversions/roas` and `/conversions/status`: Meta only (404 for other providers), ADMIN and SUPERADMIN only (OWNER gets 403). ROAS is Meta-attributed value over
 *    spend from cached daily insights (no Meta call), per campaign, never summing currencies: with mixed currencies the top-level totals are null and
 *    `totalsByCurrency` is the only usable total. It is NOT Nevent's ticket revenue (that is `nevent_paid_attribution`). Outside the insights pilot it answers 200 with empty
 *    campaigns, which looks like "no spend".
 *  - `GET /audiences`, `/audiences/capability`: all providers, local state only.
 *  - `GET /organic/*`: Meta only, behind a feature gate (404 / `supported:false` when off). Every read is a LIVE Meta Graph call (rate limit). Findings: `from` / `to` of
 *    posts and summary are ignored (always the latest 25 posts), errors are swallowed into `[]` / 404 (an empty answer can be a Meta failure or an expired token),
 *    and posts carry third-party comment authors, which are never returned here.
 *  - `GET /ads/{adId}/insights`: real, from cached daily insights, behind the insights gate (404 when not enrolled). `results` is the objective result, not purchases.
 *  - `POST /audiences/sync?segmentId=`: real for the three providers, async (202 with no run id; progress = `updatedAt` / status of `GET /audiences`), whole segment uploaded
 *    with hashed e-mail, phone, first and last name, city, country, gender and birth date plus the RAW Nevent user id (EXTERN_ID, not hashed). The eligibility check only drops
 *    deleted users and users with the Meta audience opt-out: **contacts who unsubscribed from e-mail are still uploaded**. It REPLACES the audience (an empty segment deletes the
 *    remote audience on Meta) and Meta's `DELETE /audiences` only unlinks locally: the uploaded data is not withdrawn. Hence DELETE class + confirmation token.
 *
 * @module tools/paid-media-extra
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { NeventApiError } from '../clients/base-client.js';
import { ReadApi } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asArray, asRecord, pick, clip } from './read-support.js';
import { num, toSeries } from './phase5-support.js';
import { PaidRoasSchema, PaidAudiencesSchema, PaidOrganicSchema, PaidAdInsightsSchema } from '../schemas/paid-media-extra.js';

const GATE_HINT = 'The organization may not be enrolled in this pilot or the module may be off (the backend answers 404 for both). Check nevent_paid_ads_health.';

/** `ConversionsRoasResponse` -> chart-friendly per-campaign series; null totals stay null. */
export function projectRoas(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const campaigns = asArray(r['campaigns']).map((c) => asRecord(c));
  return {
    total_spend: num(r['totalSpend']),
    total_purchase_value: num(r['totalPurchaseValue']),
    total_purchases: num(r['totalPurchases']),
    roas: num(r['roas']),
    currency: typeof r['currency'] === 'string' ? r['currency'] : null,
    totals_by_currency: asArray(r['totalsByCurrency']).map((t) => pick(t, ['currency', 'spend', 'purchaseValue', 'purchases', 'roas'])),
    roas_by_campaign: campaigns.slice(0, 50).map((c) => ({ label: clip(c['name'] ?? c['campaignId'], 80), value: num(c['roas']), campaign_id: c['campaignId'], spend: num(c['spend']), purchases: num(c['purchases']), purchase_value: num(c['purchaseValue']), currency: c['currency'] ?? null })),
    campaigns_total: campaigns.length,
    ...(r['totalSpend'] === null || r['totalSpend'] === undefined ? { note: 'Totals are empty when the ad account mixes currencies: use totals_by_currency. Empty campaigns can also mean the organization is outside the insights pilot.' } : {}),
  };
}

/**
 * Register the paid media tools of phase 5.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source and confirmation identity).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerPaidMediaExtraTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const reader = new ReadApi(dataClient, neventApiUrl);
  const gate = (caught: unknown) => (caught instanceof NeventApiError && caught.neventError.code === 'not_found' ? invalidRequest(GATE_HINT, 'not_available') : explainError(caught));

  server.tool(
    'nevent_paid_roas',
    'Return on ad spend of the organization\'s Meta campaigns, from Meta Conversions. view "roas" (default): for the period (default last 7 days) the spend, the purchases Meta attributes, their value and the ROAS, per campaign (roas_by_campaign is ready to chart) and in total; currencies are never added up, so when the ad account mixes currencies only totals_by_currency is valid. view "conversions_status": whether Meta Conversions is connected and activated and how many events were sent, discarded (with reasons) or failed in the last 24 hours. These are Meta-attributed figures, not Nevent\'s ticket revenue: for sales attributed by UTM use nevent_paid_attribution. Meta only. Read-only. Needs the Attribution module and the Admin role (the Owner role is refused by Nevent); some organizations are outside the pilot, which shows as empty data or not_available. Scoped to the active tenant by the session JWT. Also known as: ROAS, retorno de la inversión publicitaria, conversiones de Meta, API de conversiones, píxel, gasto publicitario (Marketing > Paid media).',
    PaidRoasSchema,
    { title: 'Paid ROAS', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_paid_roas');
      if (denied) return err(denied);
      const view = params.view ?? 'roas';
      const misplaced = rejectInapplicableParams(params, view, { roas: ['from', 'to'], conversions_status: [] }, ['from', 'to']);
      if (misplaced) return err(misplaced);
      if (params.from !== undefined && params.to !== undefined && params.from > params.to) return err(invalidRequest('"from" must not be after "to".', 'invalid_range', 'from'));
      try {
        if (view === 'roas') return ok({ view, ...projectRoas(await reader.nevApi('/api/ads/meta/conversions/roas', { from: params.from, to: params.to })) });
        const s = asRecord(await reader.nevApi('/api/ads/meta/conversions/status'));
        return ok({
          view,
          ...pick(s, ['gateEnabled', 'inPilotAllowlist', 'hasCapability', 'metaConnected', 'pixelConfigured', 'activated', 'lastSentAt', 'sent24h', 'discarded24h', 'failed24h', 'destinationSource', 'destinationStatus']),
          discarded_by_reason: Object.entries(asRecord(s['discardsByReason24h'])).map(([label, value]) => ({ label, value: num(value) })),
          sent_by_event: Object.entries(asRecord(s['sentByEventName24h'])).map(([label, value]) => ({ label, value: num(value) })),
        });
      } catch (caught) {
        return err(gate(caught));
      }
    }
  );

  server.tool(
    'nevent_paid_audiences',
    'Read which Nevent segments are synchronised as custom audiences with an ad provider (Meta, Google or TikTok). view "audiences" (default): each synchronised segment with its status (PENDING, SYNCING, READY, EMPTIED, FAILED, NEEDS_RECONNECT, NEEDS_TOS, UNLINKED), approximate uploaded count and last sync. view "capability": whether the provider supports audience sync for the organization, whether the account is connected, and what is missing (terms of service, ads management permission). Read-only: nothing is uploaded (uploading a segment as an audience is not offered from here). Needs the Attribution module and the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: audiencias personalizadas, públicos de Meta, customer match, sincronizar segmento con anuncios (Marketing > Paid media > Audiencias).',
    PaidAudiencesSchema,
    { title: 'Paid audiences', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_paid_audiences');
      if (denied) return err(denied);
      try {
        if ((params.view ?? 'audiences') === 'capability') {
          return ok({ provider: params.provider, view: 'capability', ...pick(await reader.nevApi(`/api/ads/${params.provider}/audiences/capability`), ['supported', 'connected', 'hasAdsManagement', 'needsTos', 'message']) });
        }
        const rows = asArray(await reader.nevApi(`/api/ads/${params.provider}/audiences`)).slice(0, 100);
        return ok({
          provider: params.provider,
          view: 'audiences',
          audiences: rows.map((a) => ({ ...pick(a, ['segmentId', 'status', 'approxUploadedCount', 'lastSyncedAt', 'updatedAt']), name: clip(asRecord(a)['name'], 100) })),
          by_status: Object.entries(rows.reduce<Record<string, number>>((m, a) => ({ ...m, [String(asRecord(a)['status'])]: (m[String(asRecord(a)['status'])] ?? 0) + 1 }), {})).map(([label, value]) => ({ label, value })),
        });
      } catch (caught) {
        return err(gate(caught));
      }
    }
  );

  server.tool(
    'nevent_paid_organic',
    'Read the ORGANIC (unpaid) side of the organization\'s Facebook pages through Meta: view "capability" (default): whether organic data is available and a page is connected. view "profiles": the pages that can be read, with followers. view "summary" (needs profile_id): followers, posts, total engagement and average engagement per post, computed over the latest 25 posts. view "posts" (needs profile_id): the latest 25 posts with type, text, reactions, comments, shares and engagement (the comments of other people are not returned). Every read calls Meta live, so it counts against Meta\'s rate limit, and a Meta error or an expired token shows as an empty answer: if a page you expect is missing, tell the user to reconnect Meta. No date filter exists. Read-only. Needs the Attribution module and the Admin or Owner role; it is behind a feature gate. Scoped to the active tenant by the session JWT. Also known as: orgánico, páginas de Facebook, alcance orgánico, publicaciones, interacciones (Marketing > Paid media > Orgánico).',
    PaidOrganicSchema,
    { title: 'Paid organic', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_paid_organic');
      if (denied) return err(denied);
      const view = params.view ?? 'capability';
      const misplaced = rejectInapplicableParams(params, view, { capability: [], profiles: [], summary: ['profile_id'], posts: ['profile_id'] }, ['profile_id']);
      if (misplaced) return err(misplaced);
      if ((view === 'summary' || view === 'posts') && params.profile_id === undefined) return err(invalidRequest(`View "${view}" needs profile_id (from the profiles view).`, 'profile_id_required', 'profile_id'));
      const base = `/api/ads/${params.provider ?? 'meta'}/organic`;
      try {
        switch (view) {
          case 'capability':
            return ok({ view, ...pick(await reader.nevApi(`${base}/capability`), ['supported', 'connected', 'message']) });
          case 'profiles': {
            const rows = asArray(await reader.nevApi(`${base}/profiles`)).slice(0, 50);
            return ok({ view, profiles: rows.map((p) => pick(p, ['id', 'name', 'handle', 'followerCount'])), ...(rows.length === 0 ? { note: 'Empty can mean no page is connected, the feature is off, or Meta failed (the backend does not tell them apart).' } : {}) });
          }
          case 'summary':
            return ok({ view, profile_id: params.profile_id, ...pick(await reader.nevApi(`${base}/profiles/${encodeURIComponent(params.profile_id!)}/summary`), ['followerCount', 'postCount', 'totalEngagement', 'avgEngagementPerPost']), window: 'latest 25 posts' });
          case 'posts': {
            const rows = asArray(await reader.nevApi(`${base}/profiles/${encodeURIComponent(params.profile_id!)}/posts`)).slice(0, 25);
            return ok({
              view,
              profile_id: params.profile_id,
              posts: rows.map((p) => ({ ...pick(p, ['id', 'type', 'createdTime', 'permalinkUrl', 'reactions', 'comments', 'shares', 'totalEngagement']), message: clip(asRecord(p)['message'], 200) })),
              engagement_by_post: rows.map((p) => ({ label: String(asRecord(p)['createdTime'] ?? '').slice(0, 10), value: num(asRecord(p)['totalEngagement']) })),
            });
          }
        }
      } catch (caught) {
        return err(gate(caught));
      }
    }
  );

  server.tool(
    'nevent_get_paid_ad_insights',
    'Daily performance of ONE ad (ad_id from nevent_list_paid_ads), for the period (default last 7 days): spend, impressions, reach, clicks, CTR, CPM, CPC, results and cost per result, pixel ROAS and, where the provider gives them, video view and engagement figures; with date series ready to chart. The existing tools stop at campaign and ad group level; this is the level below. "results" is the result of the campaign objective (often clicks), not purchases. Read-only. Needs the Attribution module and the Admin or Owner role; it answers not_available when the organization is not enrolled in the insights pilot. Scoped to the active tenant by the session JWT. Also known as: rendimiento de un anuncio, creatividad, métricas diarias del anuncio, coste por resultado (Marketing > Paid media > Anuncios).',
    PaidAdInsightsSchema,
    { title: 'Paid ad insights', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_get_paid_ad_insights');
      if (denied) return err(denied);
      if (params.from !== undefined && params.to !== undefined && params.from > params.to) return err(invalidRequest('"from" must not be after "to".', 'invalid_range', 'from'));
      try {
        const rows = asArray(await reader.nevApi(`/api/ads/${params.provider}/ads/${encodeURIComponent(params.ad_id)}/insights`, { from: params.from, to: params.to })).slice(0, 400);
        return ok({
          provider: params.provider,
          ad_id: params.ad_id,
          days: rows.map((r) => pick(r, ['date', 'spend', 'currency', 'impressions', 'reach', 'frequency', 'clicks', 'ctr', 'cpm', 'cpc', 'results', 'costPerResult', 'pixelRoas', 'hookRate', 'engagementCount', 'engagementRate', 'video3sViews', 'videoThruPlay', 'videoP100Pct'])),
          spend_by_day: toSeries(rows, 'date', 'spend'),
          clicks_by_day: toSeries(rows, 'date', 'clicks'),
          impressions_by_day: toSeries(rows, 'date', 'impressions'),
        });
      } catch (caught) {
        return err(gate(caught));
      }
    }
  );
}
