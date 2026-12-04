/**
 * Zod validation schemas of the loyalty tools (coverage phase 5).
 *
 *  1. nevent_loyalty                — READ:  nev-api GET /loyalty-accounts/{t}/{u}[/transactions], /rewards/{t}/active, /seasons/{t}/active
 *  2. nevent_adjust_loyalty_points  — WRITE: nev-api POST /loyalty-accounts/{t}/{u}/adjust-points?points=N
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

/** Bound of one manual adjustment, in points. */
export const LOYALTY_ADJUST_MAX = 10_000;

/** Input schema for `nevent_adjust_loyalty_points`. */
export const AdjustLoyaltyPointsSchema = {
  user_id: objectId('contact').describe('The contact whose balance changes (from nevent_search_contacts).'),
  points: z
    .number()
    .int()
    .min(-LOYALTY_ADJUST_MAX)
    .max(LOYALTY_ADJUST_MAX)
    .refine((n) => n !== 0, { message: 'Points must not be 0' })
    .describe(`Points to add (positive) or take away (negative), between -${LOYALTY_ADJUST_MAX} and ${LOYALTY_ADJUST_MAX}, not 0. The balance cannot go below 0.`),
  reason: z.string().trim().min(5).max(200).describe('Why the balance is adjusted (required, 5-200 characters). It is shown in the confirmation; Nevent records every manual adjustment as "Ajuste manual de puntos" without a reason.'),
  confirmed: z.boolean().optional().describe('Must be true to adjust, and only after the user explicitly agreed to this change (balance before and after). Without it nothing changes and the tool answers with the preview.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview, unchanged. Required together with confirmed=true; valid 10 minutes; refused if the balance changed since the preview.'),
};
