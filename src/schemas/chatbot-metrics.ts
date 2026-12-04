/**
 * Zod validation schema of `nevent_chatbot_metrics` (coverage phase 5, READ).
 *
 * nev-api GET /admin/support-chatbot/feedback/metrics, /corrections, /conversations, /sales-links/metrics.
 * The tenant is never a parameter: nev-api resolves it from the JWT.
 *
 * @module schemas/chatbot-metrics
 */

import { z } from 'zod';
import { isoDate } from '../tools/phase5-support.js';

export const CHATBOT_VIEWS = ['resolution', 'sales_links', 'corrections', 'conversations'] as const;
export type ChatbotView = (typeof CHATBOT_VIEWS)[number];

export const CHATBOT_CONVERSATIONS_PAGE_MAX = 25;
export const CHATBOT_CORRECTIONS_PAGE_MAX = 50;

/** Input schema for `nevent_chatbot_metrics`. */
export const ChatbotMetricsSchema = {
  view: z
    .enum(CHATBOT_VIEWS)
    .describe(
      'resolution: how conversations ended (resolved by the assistant, handled by the team, unresolved), answer feedback, team feedback and the reasons for bad answers. ' +
      'sales_links: how many times the assistant offered an event\'s ticket link and how many clicked it. ' +
      'corrections: the question and answer corrections the team taught the assistant. ' +
      'conversations: the web chat conversations (people: not available in restricted sessions).'
    ),
  from: isoDate.optional().describe('Start day (YYYY-MM-DD) of resolution and sales_links. Default: 30 days before "to".'),
  to: isoDate.optional().describe('End day (YYYY-MM-DD) of resolution and sales_links. Default: today.'),
  channel: z
    .enum(['ALL', 'WEB', 'WHATSAPP', 'WIDGET', 'INSTAGRAM'])
    .optional()
    .describe('resolution: ALL (default), WEB, WHATSAPP, WIDGET or INSTAGRAM. sales_links: ALL (default), WIDGET, WHATSAPP or INSTAGRAM (WEB is not available).'),
  cursor: z.string().trim().max(600).regex(/^[A-Za-z0-9_=.:-]+$/, 'Must be the cursor of a previous answer').optional().describe('corrections only: next_cursor of the previous answer.'),
  limit: z.number().int().min(1).max(CHATBOT_CORRECTIONS_PAGE_MAX).optional().describe(`corrections only: how many (default 25, max ${CHATBOT_CORRECTIONS_PAGE_MAX}).`),
  user_id: z.string().regex(/^[0-9a-f]{24}$/, 'Must be a 24-character lowercase hex contact ID').optional().describe('conversations only: only the conversations of this contact (from nevent_search_contacts).'),
  page: z.number().int().min(0).max(1000).optional().describe('conversations only: zero-based page (default 0).'),
  page_size: z.number().int().min(1).max(CHATBOT_CONVERSATIONS_PAGE_MAX).optional().describe(`conversations only: conversations per page (default 10, max ${CHATBOT_CONVERSATIONS_PAGE_MAX}).`),
};
