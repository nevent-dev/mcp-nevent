/**
 * Loyalty points adjustment (coverage phase 5, WRITE): nevent_adjust_loyalty_points.
 *
 * The tenant in `/loyalty-accounts/{t}/{u}/adjust-points` is the one of the SESSION, never a parameter (see `loyalty-read.ts`).
 * nev-api: POST with the delta as a QUERY param, no bounds, no reason stored (description hardcoded to "Ajuste manual de puntos"),
 * not idempotent, not atomic, changes `globalPoints` only, may change the tier, and the fan notification is a stub. Hence: bounds
 * here (+-10000, never below 0), a required reason shown in the confirmation, and the preview + confirmation token bound to the balance.
 *
 * @module tools/loyalty-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest } from './read-support.js';
import { writeAnnotations, confirmationRequired, auditAction, unknownOutcomeError } from './ops-support.js';
import { evaluateConfirmation, claimConfirmationToken, TOKEN_ALREADY_USED_MESSAGE } from './confirmation-token.js';
import { projectLoyaltyAccount, sessionTenant, NO_TENANT } from './loyalty-read.js';
import { AdjustLoyaltyPointsSchema } from '../schemas/loyalty.js';

/**
 * Register the loyalty points adjustment tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source and tenant).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerLoyaltyOpsTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const writer = new WriteApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_adjust_loyalty_points',
    'Manually add or take away loyalty points of ONE contact (get user_id from nevent_search_contacts): points between -10000 and 10000, not 0, and a required reason. The balance cannot go below 0. It changes the contact\'s points balance (which they can spend on rewards) and may change their tier; it does not change the season points, and Nevent does not notify the contact. It is a two-step action: FIRST call without confirmed (nothing changes; returns the balance now and the balance it would become, and a confirmation_token), show it to the user, and only after they explicitly agree to THIS adjustment call again with the same parameters, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the balance changed). Calling it again applies it again: never retry blindly; if a request times out check nevent_loyalty (transactions) first. Not for money: it does not move balances of the cashless wallet. Needs the Admin or Owner role and a contact of the active organization. Not offered to the support assistant. Also known as: dar puntos, quitar puntos, corregir puntos, ajuste manual de puntos, bonificar a un fan (Fidelización > Cuentas).',
    AdjustLoyaltyPointsSchema,
    writeAnnotations('Adjust loyalty points', { destructive: true, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_adjust_loyalty_points');
      if (denied) return err(denied);
      const tenant = sessionTenant(dataClient);
      if (tenant === undefined) return err(NO_TENANT);
      const base = `/loyalty-accounts/${encodeURIComponent(tenant)}/${encodeURIComponent(params.user_id)}`;

      try {
        const account = projectLoyaltyAccount(await writer.nevApiGet(base));
        const before = typeof account['points'] === 'number' ? account['points'] : undefined;
        if (before === undefined) return err(invalidRequest('The loyalty account of this contact has no points balance.', 'no_balance'));
        const after = before + params.points;
        if (after < 0) {
          return err(invalidRequest(`NOTHING WAS CHANGED. The balance is ${before}: taking away ${-params.points} would leave it below 0.`, 'balance_below_zero', 'points'));
        }

        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_adjust_loyalty_points',
          params: { user_id: params.user_id, points: params.points, reason: params.reason },
          facts: { balance: before, tier: account['tier'] ?? null },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
          change: { fact: 'balance', describe: (from, to) => `el saldo ha cambiado (${from} → ${to})` },
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'adjust_loyalty_points',
              `the points balance of this contact goes from ${before} to ${after} (${params.points > 0 ? '+' : ''}${params.points}) and may change their tier (now ${String(account['tier'] ?? 'none')}). The contact is not notified and Nevent does not record the reason.`,
              { user_id: params.user_id, balance_now: before, balance_after: after, change: params.points, tier_now: account['tier'], reason: params.reason },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }

        if (!claimConfirmationToken(decision.token)) return err(invalidRequest(TOKEN_ALREADY_USED_MESSAGE, 'confirmation_already_used'));
        let updated: Record<string, unknown>;
        try {
          updated = projectLoyaltyAccount((await writer.nevApi('POST', `${base}/adjust-points`, undefined, { points: params.points })).data);
        } catch (failure) {
          const unknown = unknownOutcomeError(failure, 'The points adjustment', 'nevent_loyalty (view transactions)');
          if (unknown) return err(unknown);
          throw failure;
        }
        auditAction('nevent_adjust_loyalty_points', { userId: params.user_id, points: params.points, before, after });
        return ok({
          done: true,
          user_id: params.user_id,
          change: params.points,
          balance_before: before,
          balance_expected: after,
          account: updated,
          ...(typeof updated['points'] === 'number' && updated['points'] < 0 ? { warning: 'The balance is now NEGATIVE: another change happened at the same time (Nevent does not lock the account). Tell the user and correct it.' } : {}),
          note: 'Nevent applies the tier change after saving, so the tier shown here can still be the old one: read it again with nevent_loyalty (view account).',
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
