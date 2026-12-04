/**
 * Zod validation schemas of the engagement read tools (coverage phase 5): challenges, merchandising,
 * the game and the cashless wallet movements. All READ, all scoped to the tenant of the JWT.
 *
 * @module schemas/engagement
 */

import { z } from 'zod';
import { safeId, objectId } from '../tools/phase5-support.js';

// --- nevent_challenge_stats -------------------------------------------------

export const CHALLENGE_VIEWS = ['list', 'stats', 'participants'] as const;
export const CHALLENGE_PARTICIPANTS_MAX = 50;

/** Input schema for `nevent_challenge_stats`. */
export const ChallengeStatsSchema = {
  view: z
    .enum(CHALLENGE_VIEWS)
    .optional()
    .describe('list (default): the challenges of the organization with dates, status and number of participants. stats: completion figures of one challenge (needs challenge_id). participants: who joined one challenge and how far they got (needs challenge_id; people: not available in restricted sessions).'),
  challenge_id: safeId('challenge').optional().describe('stats and participants: the id of the challenge (from the list view).'),
  limit: z.number().int().min(1).max(CHALLENGE_PARTICIPANTS_MAX).optional().describe(`participants: how many (default 25, max ${CHALLENGE_PARTICIPANTS_MAX}); the answer says how many exist.`),
};

// --- nevent_merch_sales -----------------------------------------------------

export const MERCH_VIEWS = ['list', 'sales', 'delivery'] as const;
export const MERCH_LIST_MAX = 50;
export const MERCH_SALES_MAX = 100;

/** Input schema for `nevent_merch_sales`. */
export const MerchSalesSchema = {
  view: z
    .enum(MERCH_VIEWS)
    .optional()
    .describe('list (default): the merchandising products with price, stock, available and sold units. sales: the units sold of one product, by day and the latest buyers (needs merch_id; people: not available in restricted sessions). delivery: the delivery options and standard fee of one product (needs merch_id).'),
  merch_id: safeId('merchandising product').optional().describe('sales and delivery: the id of the product (from the list view).'),
  search: z.string().trim().min(1).max(100).optional().describe('list: text to search in the products.'),
  category: z.string().trim().min(1).max(60).optional().describe('list: only this category.'),
  page: z.number().int().min(0).max(1000).optional().describe('list: zero-based page (default 0).'),
  page_size: z.number().int().min(1).max(MERCH_LIST_MAX).optional().describe(`list: products per page (default 20, max ${MERCH_LIST_MAX}).`),
};

// --- nevent_game_overview ---------------------------------------------------

export const GAME_VIEWS = ['configuration', 'awards', 'leaderboard'] as const;
export const GAME_LEADERBOARD_TOP = 25;

/** Input schema for `nevent_game_overview`. */
export const GameOverviewSchema = {
  view: z
    .enum(GAME_VIEWS)
    .describe('configuration: the games enabled for the organization with their limits, rewards and loyalty conversion. awards: the in-game awards with stock. leaderboard: the leaderboards of one game (needs game_id); with leaderboard_type and period_identifier, the top of one leaderboard.'),
  game_id: safeId('game').optional().describe('awards (optional filter) and leaderboard (required): the game id, from the configuration view.'),
  leaderboard_type: z.string().regex(/^[A-Z_]{2,30}$/, 'Must be an upper-case code such as WEEKLY').optional().describe('leaderboard: the type of leaderboard (as listed by the leaderboard view without it).'),
  period_identifier: z.string().regex(/^[A-Za-z0-9_.:-]{1,40}$/, 'Must be a period identifier such as 2026-W48').optional().describe('leaderboard: the period (as listed). Together with leaderboard_type returns the ranking.'),
};

// --- nevent_wallet_movements ------------------------------------------------

export const WALLET_PAGE_MAX = 50;

/** Input schema for `nevent_wallet_movements`. */
export const WalletMovementsSchema = {
  user_id: objectId('contact').describe('The contact whose cashless wallet movements to read (from nevent_search_contacts). It must be a fan of the active organization.'),
  currency: z.string().regex(/^[A-Z]{3}$/, 'Must be a 3-letter currency code such as EUR').describe('Currency of the wallet (ISO 4217, e.g. EUR).'),
  page: z.number().int().min(0).max(1000).optional().describe('Zero-based page (default 0), latest movements first.'),
  page_size: z.number().int().min(1).max(WALLET_PAGE_MAX).optional().describe(`Movements per page (default 20, max ${WALLET_PAGE_MAX}).`),
};
