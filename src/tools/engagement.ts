/**
 * Engagement reads (coverage phase 5, READ): challenges, merchandising, the game and wallet movements.
 *
 *  1. nevent_challenge_stats   — /admin/challenges (list, stats, participants)
 *  2. nevent_merch_sales       — /merch (list), /merch/{id}/sales, /merch/{id}/delivery
 *  3. nevent_game_overview     — /admin/game/configuration, /admin/game/awards, /admin/game/leaderboards
 *  4. nevent_wallet_movements  — /user-wallet/admin/user/{userId}/movements (READ ONLY: no add / subtract balance)
 *
 * ## Verified against nev-api origin/development
 *
 *  - Challenges: ADMIN/OWNER/SUPERADMIN + MODULE_SUPERAPP, tenant ownership checked. `/{id}/participants` is not paginated and returns the
 *    participant's e-mail (cut here, e-mail masked); `/stats` is computed in memory, no side effects.
 *  - Merch: reads need ADMIN/SUPERADMIN/OWNER (list also STAFF), hierarchical tenant scope. `/{id}/sales` is not paginated and carries buyer
 *    name and e-mail (initials and masked e-mail here). NOT used: `/{id}/delivery/{purchaseId}` (a home address; it also ignores `merchId`),
 *    `/{id}/upload` (returns a signed upload URL).
 *  - Game: MODULE_SUPERAPP + role; the leaderboard entries carry `userName` / `userAvatar` (name only for unrestricted sessions, avatar never).
 *    NOT used: `/admin/game/websocket/status` (it lists the connected users of EVERY organization: cross-tenant leak in nev-api, and fake
 *    `connectedAt` / endpoint values) and every write.
 *  - Wallet movements: `currency` is required, `size` has NO cap in nev-api (the documented 100 is not enforced; capped to 50 here), the
 *    admin must share the tenant of the fan (409 otherwise). Only the read: the balance add / subtract endpoints are excluded by product decision.
 *
 * ## Personal data
 *
 * Views that list people (participants, sales, a leaderboard's names, wallet movements) are refused when `shouldMaskPersonalData()` is true
 * (support bot, read-only clients, undetermined session) except the leaderboard, which then omits the names. Aggregates stay available.
 *
 * @module tools/engagement
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { shouldMaskPersonalData } from '../call-context.js';
import { ReadApi } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asArray, asRecord, pick, clip } from './read-support.js';
import { num, maskedEmail, initialsOrName } from './phase5-support.js';
import { ChallengeStatsSchema, MerchSalesSchema, GameOverviewSchema, WalletMovementsSchema, GAME_LEADERBOARD_TOP, MERCH_SALES_MAX } from '../schemas/engagement.js';

const restricted = (what: string) =>
  invalidRequest(`${what} is not available in this session (it contains people).`, 'not_available_in_restricted_session', 'view');

/** Counts of an array of rows by a key, as `[{label, value}]`. */
function countBy(rows: Array<Record<string, unknown>>, key: string): Array<{ label: string; value: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(String(row[key] ?? 'UNKNOWN'), (counts.get(String(row[key] ?? 'UNKNOWN')) ?? 0) + 1);
  return [...counts.entries()].map(([label, value]) => ({ label, value }));
}

/** `YYYY-MM-DD` of an ISO instant. */
const day = (value: unknown): string | undefined => (typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : undefined);

/**
 * Register the engagement read tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerEngagementTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  server.tool(
    'nevent_challenge_stats',
    'Read the challenges (retos, check-in campaigns in the app) of the organization. view "list" (default): the challenges with dates, status, number of check-ins and participants. view "stats" (needs challenge_id): participants, how many are active / completed / abandoned (ready to chart), completion rate, average check-ins and progress. view "participants" (needs challenge_id): who joined and how far they got (user id, status, check-ins completed, streak, last check-in, e-mail masked); not available to the support assistant nor to read-only connections. Read-only. Needs the app (Super App) module and the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: retos, desafíos, check-ins, participantes del reto, tasa de finalización (Super App > Retos).',
    ChallengeStatsSchema,
    { title: 'Challenge stats', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_challenge_stats');
      if (denied) return err(denied);
      const view = params.view ?? 'list';
      const misplaced = rejectInapplicableParams(params, view, { list: [], stats: ['challenge_id'], participants: ['challenge_id', 'limit'] }, ['challenge_id', 'limit']);
      if (misplaced) return err(misplaced);
      if (view !== 'list' && params.challenge_id === undefined) return err(invalidRequest(`View "${view}" needs challenge_id.`, 'challenge_id_required', 'challenge_id'));
      if (view === 'participants' && shouldMaskPersonalData()) return err(restricted('The list of participants'));

      try {
        if (view === 'list') {
          const rows = asArray(await api.nevApi('/admin/challenges')).slice(0, 100);
          return ok({ view, challenges: rows.map((r) => ({ ...pick(r, ['id', 'startDate', 'endDate', 'status', 'totalCheckIns', 'intervalDays', 'participantCount', 'eventId']), name: clip(asRecord(r)['name'], 100) })), total: rows.length });
        }
        const id = encodeURIComponent(params.challenge_id!);
        if (view === 'stats') {
          const s = asRecord(await api.nevApi(`/admin/challenges/${id}/stats`));
          return ok({
            view,
            challenge_id: params.challenge_id,
            participants: s['totalParticipants'],
            by_status: [
              { label: 'ACTIVE', value: num(s['activeParticipants']) },
              { label: 'COMPLETED', value: num(s['completedParticipants']) },
              { label: 'ABANDONED', value: num(s['abandonedParticipants']) },
            ],
            completion_rate_percent: s['completionRate'],
            total_check_ins: s['totalCheckIns'],
            average_check_ins_per_user: s['averageCheckInsPerUser'],
            average_progress_percent: s['averageProgressPercentage'],
            expected_check_ins_per_user: s['expectedCheckInsPerUser'],
          });
        }
        const limit = params.limit ?? 25;
        const rows = asArray(await api.nevApi(`/admin/challenges/${id}/participants`)).map((r) => asRecord(r));
        return ok({
          view,
          challenge_id: params.challenge_id,
          participants: rows.slice(0, limit).map((r) => ({ user_id: r['userId'], status: r['status'], joined_at: r['joinedAt'], completed_check_ins: r['completedCheckIns'], current_streak: r['currentStreak'], last_check_in: r['lastCheckInDate'], email: maskedEmail(r['userEmail']) })),
          by_status: countBy(rows, 'status'),
          total: rows.length,
          ...(rows.length > limit ? { truncated: true } : {}),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  server.tool(
    'nevent_merch_sales',
    'Read the merchandising (merch) of the organization. view "list" (default): the products with category, price, stock, available and sold units and whether they are active; search and category filters, paginated. view "sales" (needs merch_id): units sold of one product, ready to chart by day, how many were delivered, and the latest buyers (initials and masked e-mail); not available to the support assistant nor to read-only connections. view "delivery" (needs merch_id): the delivery options and the standard delivery fee. Read-only: the delivery address of a purchase is not returned (it is in the Nevent admin panel). Needs the Admin or Owner role; products and sales of sub-organizations are included. Scoped to the active tenant by the session JWT. Also known as: merchandising, tienda, productos, camisetas, ventas de merch, entregas (Contenido > Merchandising).',
    MerchSalesSchema,
    { title: 'Merch sales', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_merch_sales');
      if (denied) return err(denied);
      const view = params.view ?? 'list';
      const misplaced = rejectInapplicableParams(params, view, { list: ['search', 'category', 'page', 'page_size'], sales: ['merch_id'], delivery: ['merch_id'] }, ['merch_id', 'search', 'category', 'page', 'page_size']);
      if (misplaced) return err(misplaced);
      if (view !== 'list' && params.merch_id === undefined) return err(invalidRequest(`View "${view}" needs merch_id.`, 'merch_id_required', 'merch_id'));
      if (view === 'sales' && shouldMaskPersonalData()) return err(restricted('The sales of a product (with their buyers)'));

      try {
        if (view === 'list') {
          const raw = await api.nevApi('/merch', { search: params.search, category: params.category, page: params.page ?? 0, size: params.page_size ?? 20 });
          const record = asRecord(raw);
          const rows = asArray(raw);
          return ok({
            view,
            products: rows.map((r) => ({ ...pick(r, ['id', 'category', 'active', 'state', 'regularPrice', 'displayPrice', 'currency', 'stock', 'available', 'sold', 'collection']), name: clip(asRecord(r)['itemName'], 100) })),
            ...(typeof record['totalElements'] === 'number' ? { total: record['totalElements'] } : {}),
            note: 'Prices as stored by Nevent.',
          });
        }
        const id = encodeURIComponent(params.merch_id!);
        if (view === 'delivery') {
          const d = asRecord(await api.nevApi(`/merch/${id}/delivery`));
          return ok({ view, merch_id: params.merch_id, options: d['options'], standard_fee: d['standardFee'] });
        }
        const rows = asArray(await api.nevApi(`/merch/${id}/sales`)).map((r) => asRecord(r));
        const byDay = new Map<string, number>();
        for (const r of rows) {
          const d = day(r['createdAt']);
          if (d !== undefined) byDay.set(d, (byDay.get(d) ?? 0) + (num(r['quantity']) ?? 1));
        }
        return ok({
          view,
          merch_id: params.merch_id,
          units_sold: rows.reduce((sum, r) => sum + (num(r['quantity']) ?? 1), 0),
          delivered: rows.filter((r) => r['delivered'] === true).length,
          sales_by_day: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, value })),
          latest_sales: rows
            .sort((a, b) => String(b['createdAt'] ?? '').localeCompare(String(a['createdAt'] ?? '')))
            .slice(0, MERCH_SALES_MAX)
            .map((r) => ({ purchase_id: r['purchaseId'], product: clip(r['name'], 80), quantity: r['quantity'], variant: r['variant'], buyer: initialsOrName(r['ownedByName'], true), email: maskedEmail(r['ownedByEmail']), delivered: r['delivered'], delivered_at: r['deliveredAt'], created_at: r['createdAt'] })),
          total_rows: rows.length,
          ...(rows.length > MERCH_SALES_MAX ? { truncated: true } : {}),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  server.tool(
    'nevent_game_overview',
    'Read the in-app game of the organization. view "configuration": the games enabled with their daily limits, rewards and loyalty-points conversion. view "awards" (optional game_id): the awards players can win, with reward type and amount, stock and whether they are active. view "leaderboard" (needs game_id): without leaderboard_type and period_identifier, the leaderboards that exist (type, period, players); with both, the top 25 of that ranking (rank, score and, for the Admin or Owner, the player name). Read-only; the live connections monitor is not offered. Needs the app (Super App) module and the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: juego, ranking, clasificación, premios del juego, configuración del juego (Super App > Juego).',
    GameOverviewSchema,
    { title: 'Game overview', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_game_overview');
      if (denied) return err(denied);
      const view = params.view;
      const misplaced = rejectInapplicableParams(params, view, { configuration: [], awards: ['game_id'], leaderboard: ['game_id', 'leaderboard_type', 'period_identifier'] }, ['game_id', 'leaderboard_type', 'period_identifier']);
      if (misplaced) return err(misplaced);
      if (view === 'leaderboard' && params.game_id === undefined) return err(invalidRequest('View "leaderboard" needs game_id (from the configuration view).', 'game_id_required', 'game_id'));
      if ((params.leaderboard_type === undefined) !== (params.period_identifier === undefined)) {
        return err(invalidRequest('leaderboard_type and period_identifier go together.', 'leaderboard_selector_incomplete', 'period_identifier'));
      }

      try {
        if (view === 'configuration') {
          const rows = asArray(await api.nevApi('/admin/game/configuration')).slice(0, 20);
          return ok({
            view,
            games: rows.map((r) => {
              const c = asRecord(r);
              return { game_id: c['gameId'], enabled: c['enabled'], default_leaderboard_type: c['defaultLeaderboardType'], daily_limits: pick(c['dailyLimits'], ['maxGamesPerDay', 'maxSubmissionsPerDay', 'enabled', 'timezone']), rewards: pick(c['rewards'], ['enabled', 'playReward', 'personalBestReward']), loyalty: pick(c['loyalty'], ['enabled', 'scoreToPointsConversionRate', 'category', 'minScoreThreshold']), sponsors: asArray(c['sponsors']).slice(0, 10).map((s) => pick(s, ['name', 'active', 'displayOrder'])) };
            }),
          });
        }
        if (view === 'awards') {
          const rows = asArray(await api.nevApi('/admin/game/awards', { gameId: params.game_id })).slice(0, 100);
          return ok({ view, awards: rows.map((r) => ({ ...pick(r, ['id', 'gameId', 'rewardType', 'rewardCurrency', 'rewardAmount', 'isPromotional', 'stock', 'initialStock', 'active']), name: clip(asRecord(r)['name'], 100) })) });
        }
        const gid = encodeURIComponent(params.game_id!);
        if (params.leaderboard_type === undefined) {
          const rows = asArray(await api.nevApi(`/admin/game/leaderboards/${gid}`)).slice(0, 60);
          return ok({ view, game_id: params.game_id, leaderboards: rows.map((r) => pick(r, ['leaderboardType', 'periodIdentifier', 'periodStart', 'periodEnd', 'totalPlayers', 'lastUpdatedAt', 'active'])) });
        }
        const lb = asRecord(await api.nevApi(`/admin/game/leaderboards/${gid}/detail`, { leaderboardType: params.leaderboard_type, periodIdentifier: params.period_identifier }));
        const mask = shouldMaskPersonalData();
        return ok({
          view,
          game_id: params.game_id,
          leaderboard_type: lb['leaderboardType'],
          period: lb['periodIdentifier'],
          total_players: lb['totalPlayers'],
          top: asArray(lb['entries']).slice(0, GAME_LEADERBOARD_TOP).map((e) => ({ rank: asRecord(e)['rank'], score: asRecord(e)['score'], ...(mask ? {} : { player: clip(asRecord(e)['userName'], 60) }) })),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  server.tool(
    'nevent_wallet_movements',
    'Read the movements of ONE contact\'s cashless wallet (user_id from nevent_search_contacts, currency required, e.g. EUR): date, type (TOPUP / DEBIT / CREDIT / REFUND / BONUS ...), concept, amount (real, promotional and total), and the balance after, latest first, plus a daily series of the total movement ready to chart. READ ONLY: this tool cannot add or subtract balance and nothing in Nevent\'s MCP can; money adjustments are done in the Nevent admin panel. The contact must be a fan of the active organization. Not available to the support assistant nor to read-only connections. Needs the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: movimientos del monedero, cashless, saldo del fan, recargas y consumos, historial de la pulsera (Audiencia > Fans > ficha > Monedero).',
    WalletMovementsSchema,
    { title: 'Wallet movements', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_wallet_movements');
      if (denied) return err(denied);
      if (shouldMaskPersonalData()) return err(restricted('The wallet movements of a contact'));

      try {
        const size = params.page_size ?? 20;
        const raw = asRecord(await api.nevApi(`/user-wallet/admin/user/${encodeURIComponent(params.user_id)}/movements`, { currency: params.currency, page: params.page ?? 0, size }));
        const rows = asArray(raw['content']).slice(0, size).map((r) => asRecord(r));
        const byDay = new Map<string, number>();
        for (const r of rows) {
          const d = day(r['createdAt']);
          if (d !== undefined) byDay.set(d, (byDay.get(d) ?? 0) + (num(asRecord(r['movementAmount'])['totalMovementAmount']) ?? 0));
        }
        return ok({
          user_id: params.user_id,
          currency: params.currency,
          movements: rows.map((r) => ({
            created_at: r['createdAt'],
            type: r['movementType'],
            balance_type: r['balanceType'],
            concept: clip(r['conceptKey'] ?? r['concept'], 100),
            amount_total: asRecord(r['movementAmount'])['totalMovementAmount'],
            amount_real: asRecord(r['movementAmount'])['realMovementAmount'],
            amount_promo: asRecord(r['movementAmount'])['promoMovementAmount'],
            balance_after: asRecord(r['newBalance'])['newTotalBalance'],
          })),
          movement_by_day: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, value })),
          total: raw['totalElements'],
          total_pages: raw['totalPages'],
          page: raw['number'] ?? params.page ?? 0,
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
