/**
 * Loyalty program reads (coverage phase 5, READ): nevent_loyalty. The points adjustment is deferred (see the coverage doc).
 *
 * ## Tenant
 *
 * `/loyalty-accounts/{tenantId}/{userId}` takes the tenant from the PATH. nev-api validates it against the caller's
 * (hierarchical) reach and requires the contact to be a fan of that tenant, but a client must never choose it: the tools
 * always use the tenant of the session (the JWT claim / active tenant) and never accept one as a parameter. `/rewards/{t}/active` and
 * `/seasons/{t}/active` do NOT check the path tenant at all in nev-api, which is one more reason to send our own.
 *
 * ## Endpoints (nev-api, verified on origin/development)
 *
 * | view / action      | endpoint                                              | notes |
 * |--------------------|-------------------------------------------------------|-------|
 * | account            | GET /loyalty-accounts/{t}/{u}                         | ADMIN/OWNER/SUPERADMIN; ids and numbers only (`globalPoints`, `currentSeasonPoints`, `currentTier` name); the embedded transaction list is not returned; 404 for no account |
 * | transactions       | GET /loyalty-accounts/{t}/{u}/transactions           | unpaginated, order not guaranteed: sorted and cut here |
 * | rewards            | GET /rewards/{t}/active                               | no role check in nev-api (any signed-in user); active rewards of the tenant |
 * | season             | GET /seasons/{t}/active                               | no role check; 404 without an active season |
 * | adjust             | POST /loyalty-accounts/{t}/{u}/adjust-points?points=N | the delta is a QUERY param; no bounds, no reason stored, not idempotent, not atomic; changes `globalPoints` only (not the season points); may change the tier; the fan notification is a stub (nobody is told) |
 *
 * ## Not exposed, and why
 *
 *  - `/loyalty/tiers/*`: nev-api takes the tenant from the app id header, not from the JWT, so it cannot be scoped to the session. The tier NAME of an account is in `account`.
 *  - Reward redemption (`POST /rewards/{t}/{u}/redeem/{id}`), season end, reward / season / tier creation: nev-api has no role or tenant check on them (security finding, see the coverage doc).
 *  - Loyalty is not in use by any organization in production yet (the tier-demotion scheduler is disabled for that reason).
 *
 * ## Personal data
 *
 * `account` and `transactions` are about one identified contact: refused when `shouldMaskPersonalData()`.
 * `rewards` and `season` are program configuration and stay available.
 *
 * @module tools/loyalty
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { shouldMaskPersonalData } from '../call-context.js';
import { ReadApi } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asArray, asRecord, pick, clip } from './read-support.js';
import { confirmationIdentity } from './confirmation-token.js';
import { LoyaltySchema, type LoyaltyView } from '../schemas/loyalty.js';

const VIEW_PARAMS: Readonly<Record<LoyaltyView, readonly string[]>> = {
  account: ['user_id'],
  transactions: ['user_id', 'limit'],
  rewards: [],
  season: [],
};

/** The tenant of the session, or an error envelope when it cannot be determined. */
export function sessionTenant(dataClient: DataClient): string | undefined {
  const { tenantId } = confirmationIdentity(dataClient);
  return /^[A-Za-z0-9_-]{1,64}$/.test(tenantId) ? tenantId : undefined;
}

export const NO_TENANT = invalidRequest('The organization of this session could not be determined: sign in again.', 'no_active_tenant');

/** `LoyaltyAccount` -> balances; never the embedded transactions. */
export function projectLoyaltyAccount(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  return { user_id: r['userId'], points: r['globalPoints'], season_points: r['currentSeasonPoints'], season_id: r['currentSeasonId'], tier: r['currentTier'] };
}

/**
 * Register the loyalty read tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source and tenant).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerLoyaltyReadTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const reader = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_loyalty',
    'Read the loyalty (points) program of the organization. view "account": the points balance, the points of the current season and the tier of one contact (needs user_id). view "transactions": the latest point movements of one contact, with type (ACUMULACION = earned, REDENCION = spent), description and date, latest first. view "rewards": the active rewards with their points cost, type, fulfilment and stock (-1 = unlimited). view "season": the season in progress, its dates, theme and what happens to the points when it ends. Read-only. The two contact views are not available to the support assistant nor to read-only connections. The organization is always the one of the session: there is no tenant parameter. Needs the Admin or Owner role. Few organizations use loyalty today: "no account" / "no active season" are normal answers. Also known as: puntos, fidelización, programa de fidelidad, saldo de puntos, nivel, recompensas, temporada (Fidelización).',
    LoyaltySchema,
    { title: 'Loyalty program', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_loyalty');
      if (denied) return err(denied);

      const view = params.view;
      const misplaced = rejectInapplicableParams(params, view, VIEW_PARAMS, ['user_id', 'limit']);
      if (misplaced) return err(misplaced);
      const contactView = view === 'account' || view === 'transactions';
      if (contactView && params.user_id === undefined) return err(invalidRequest(`View "${view}" needs user_id.`, 'user_id_required', 'user_id'));
      if (contactView && shouldMaskPersonalData()) {
        return err(invalidRequest('The loyalty data of a contact is not available in this session. The rewards and season views are.', 'not_available_in_restricted_session', 'view'));
      }
      const tenant = sessionTenant(dataClient);
      if (tenant === undefined) return err(NO_TENANT);
      const t = encodeURIComponent(tenant);

      try {
        switch (view) {
          case 'account':
            return ok({ view, ...projectLoyaltyAccount(await reader.nevApi(`/loyalty-accounts/${t}/${encodeURIComponent(params.user_id!)}`)) });
          case 'transactions': {
            const limit = params.limit ?? 20;
            const rows = asArray(await reader.nevApi(`/loyalty-accounts/${t}/${encodeURIComponent(params.user_id!)}/transactions`))
              .map((x) => asRecord(x))
              .sort((a, b) => String(b['timestamp'] ?? '').localeCompare(String(a['timestamp'] ?? '')));
            return ok({
              view,
              user_id: params.user_id,
              transactions: rows.slice(0, limit).map((r) => ({ ...pick(r, ['points', 'type', 'category', 'timestamp', 'sourceEventId', 'seasonId']), description: clip(r['description'], 120) })),
              total: rows.length,
              ...(rows.length > limit ? { truncated: true } : {}),
            });
          }
          case 'rewards': {
            const rows = asArray(await reader.nevApi(`/rewards/${t}/active`)).slice(0, 50);
            return ok({ view, rewards: rows.map((r) => ({ ...pick(r, ['id', 'type', 'pointsCost', 'validFrom', 'validTo', 'fulfillmentType', 'stock']), name: clip(asRecord(r)['name'], 100), description: clip(asRecord(r)['description'], 200) })) });
          }
          case 'season':
            return ok({ view, season: pick(await reader.nevApi(`/seasons/${t}/active`), ['id', 'name', 'theme', 'startDate', 'endDate', 'objective', 'resetMode', 'carryOverRate', 'active']) });
        }
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
