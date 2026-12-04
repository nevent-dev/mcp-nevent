/**
 * Zod validation schemas of the inbox tools (coverage phase 5).
 *
 *  1. nevent_list_inbox_threads        — READ:   nev-api GET /admin/inbox/threads, /admin/inbox/threads/counters
 *  2. nevent_reply_conversation        — DELETE: nev-api POST /ai/handoff/conversations/{id}/reply | /resolve, POST /ai/handoff/takeover
 *  3. nevent_instagram_comments        — READ:   nev-api GET /admin/inbox/instagram/comments[/overview]
 *  4. nevent_moderate_instagram_comment — DELETE: nev-api POST /admin/inbox/instagram/comments/{id}/reply | private-reply | hide | show
 *
 * The tenant is never a parameter: nev-api resolves it from the JWT.
 *
 * @module schemas/inbox
 */

import { z } from 'zod';
import { safeId } from '../tools/phase5-support.js';

export const INBOX_VIEWS = ['threads', 'counters'] as const;
export type InboxView = (typeof INBOX_VIEWS)[number];

const upper = z.string().regex(/^[A-Z_]{2,24}$/, 'Must be an upper-case code such as ESCALATED');

export const INBOX_PAGE_MAX = 50;

/** Input schema for `nevent_list_inbox_threads`. */
export const ListInboxThreadsSchema = {
  view: z
    .enum(INBOX_VIEWS)
    .optional()
    .describe('threads (default): the conversations of the inbox, newest activity first. counters: how many there are by state and by channel.'),
  state: upper.optional().describe('Only conversations in this state: BOT (the assistant answers), ESCALATED (waiting for a person), HUMAN (a person is answering) or RESOLVED.'),
  channel: upper.optional().describe('Only this channel: WEB, WHATSAPP, WIDGET or INSTAGRAM.'),
  assigned: z.enum(['me', 'none']).optional().describe('me: the ones assigned to the connected user. none: the escalated ones nobody has taken yet.'),
  user_id: z.string().regex(/^[0-9a-f]{24}$/, 'Must be a 24-character lowercase hex contact ID').optional().describe('Only the conversations of this contact (24-char hex, from nevent_search_contacts).'),
  q: z.string().trim().min(2).max(100).optional().describe('Text to search in the conversations (a name, a handle or part of a message). Search answers are not paginated.'),
  cursor: z.string().trim().max(600).regex(/^[A-Za-z0-9_=.:-]+$/, 'Must be the cursor of a previous answer').optional().describe('next_cursor of the previous answer, to read the next page. View threads only.'),
  page_size: z.number().int().min(1).max(INBOX_PAGE_MAX).optional().describe(`Conversations per page (default 25, max ${INBOX_PAGE_MAX}). View threads only.`),
};

export const REPLY_ACTIONS = ['reply', 'resolve', 'takeover'] as const;
export type ReplyAction = (typeof REPLY_ACTIONS)[number];
export const REPLY_TEXT_MAX = 1000;
export const TAKEOVER_CHANNELS = ['WEB', 'WHATSAPP', 'WIDGET', 'INSTAGRAM'] as const;

/** Input schema for `nevent_reply_conversation`. */
export const ReplyConversationSchema = {
  action: z
    .enum(REPLY_ACTIONS)
    .describe(
      'reply: send a message to the person, as a human agent, on a conversation already taken over (WhatsApp, Instagram, web or widget). ' +
      'resolve: close a conversation a person was handling. ' +
      'takeover: take a conversation over from the assistant so a person answers it (the assistant stops answering).'
    ),
  conversation_id: safeId('conversation').optional().describe('reply and resolve (required): the support_conversation_id of the inbox thread. takeover: alternative to thread_key (exactly one of the two).'),
  thread_key: safeId('thread').optional().describe('takeover: the thread_key of the inbox thread (alternative to conversation_id; exactly one of the two). The thread must be in state BOT or ESCALATED.'),
  channel: z.enum(TAKEOVER_CHANNELS).optional().describe('takeover only, optional: the channel you expect; Nevent reports the real one and it is refused if it differs.'),
  text: z.string().trim().min(1).max(REPLY_TEXT_MAX).optional().describe(`reply only: the message, up to ${REPLY_TEXT_MAX} characters. It is sent as written to a real person.`),
  confirmed: z.boolean().optional().describe('Must be true to act, and only after the user explicitly agreed to THIS action on THIS conversation (read them the text of a reply). Without it nothing happens and the tool answers with what would happen.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview (the first call without confirmed), unchanged. Required together with confirmed=true; valid 10 minutes, refused if anything changed.'),
};

export const INSTAGRAM_COMMENT_VIEWS = ['list', 'overview'] as const;
export const INSTAGRAM_COMMENT_FILTERS = ['UNANSWERED', 'ANSWERED', 'HIDDEN'] as const;
export type InstagramCommentFilter = (typeof INSTAGRAM_COMMENT_FILTERS)[number];

/** Input schema for `nevent_instagram_comments`. */
export const InstagramCommentsSchema = {
  view: z.enum(INSTAGRAM_COMMENT_VIEWS).optional().describe('list (default): the comments on the posts of the connected Instagram account, grouped by post. overview: how many comments there are and how many are unanswered.'),
  filter: z.enum(INSTAGRAM_COMMENT_FILTERS).optional().describe('UNANSWERED (default), ANSWERED or HIDDEN. View list only.'),
  cursor: z.string().trim().max(600).regex(/^[A-Za-z0-9_=.:-]+$/, 'Must be the cursor of a previous answer').optional().describe('next_cursor of the previous answer. View list only; each page has up to 50 comments.'),
};

export const MODERATION_ACTIONS = ['reply', 'private_reply', 'hide', 'show'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

/** Input schema for `nevent_moderate_instagram_comment`. */
export const ModerateInstagramCommentSchema = {
  action: z
    .enum(MODERATION_ACTIONS)
    .describe(
      'reply: publish a PUBLIC reply under the comment (everyone sees it; it cannot be edited or deleted from here). ' +
      'private_reply: send the author a PRIVATE message (DM), once per comment and only within 7 days of the comment. ' +
      'hide: hide the comment from everyone but its author. show: undo a hide.'
    ),
  comment_id: safeId('Instagram comment').describe('comment_id from nevent_instagram_comments.'),
  text: z.string().trim().min(1).max(REPLY_TEXT_MAX).optional().describe(`reply and private_reply: the text, up to ${REPLY_TEXT_MAX} characters.`),
  confirmed: z.boolean().optional().describe('Must be true to act, and only after the user explicitly agreed to THIS action on THIS comment (show them the comment and the text). Without it nothing happens.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview, unchanged. Required together with confirmed=true; valid 10 minutes.'),
};
