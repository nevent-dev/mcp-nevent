/**
 * Zod validation schemas of the loyalty tools (coverage phase 5).
 *
 *  1. nevent_loyalty                — READ:  nev-api GET /loyalty-accounts/{t}/{u}[/transactions], /rewards/{t}/active, /seasons/{t}/active
 *
 * The manual points adjustment (`nevent_adjust_loyalty_points`) is deferred: see docs/mcp-api-coverage-gap-2026-12.md.
 *
 * `{t}` is ALWAYS the tenant of the session (never a parameter): several of these endpoints take the tenant
 * from the path and do not check it against the caller (rewards, seasons).
 *
 * @module schemas/loyalty
 */

import { z } from 'zod';
import { objectId } from '../tools/phase5-support.js';

export const LOYALTY_VIEWS = ['account', 'transactions', 'rewards', 'season'] as const;
export type LoyaltyView = (typeof LOYALTY_VIEWS)[number];

export const LOYALTY_TRANSACTIONS_MAX = 50;

/** Input schema for `nevent_loyalty`. */
export const LoyaltySchema = {
  view: z
    .enum(LOYALTY_VIEWS)
    .describe(
      'account: the points balance, season points and tier of one contact (needs user_id). ' +
      'transactions: the latest point movements of one contact (needs user_id). ' +
      'rewards: the active rewards of the loyalty program with their cost and stock. ' +
      'season: the season in progress.'
    ),
  user_id: objectId('contact').optional().describe('account and transactions: the contact (from nevent_search_contacts). Not available in restricted sessions.'),
  limit: z.number().int().min(1).max(LOYALTY_TRANSACTIONS_MAX).optional().describe(`transactions: how many, latest first (default 20, max ${LOYALTY_TRANSACTIONS_MAX}).`),
};
