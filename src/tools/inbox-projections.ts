/**
 * Allow-list projections of the inbox endpoints (coverage phase 5).
 *
 * The inbox holds what fans write to the organization: names, Instagram handles and message text. These
 * projections keep ids, states, dates and counters; the person-related fields (name, handle, message
 * preview, comment author and text) are dropped when `mask` is true (restricted sessions). The tools that use
 * them are in any case hidden from the support bot and read-only connections (`EXCLUDED_TOOLS_*`): the mask is
 * the second barrier, for a session whose restriction could not be determined (fail-closed).
 *
 * @module tools/inbox-projections
 */

import { asRecord, asArray, clip, pick } from './read-support.js';
import { num } from './phase5-support.js';

const PREVIEW_MAX = 200;
const COMMENT_MAX = 500;

/** One row of `GET /admin/inbox/threads`. */
export function projectInboxThread(raw: unknown, mask: boolean): Record<string, unknown> {
  const record = asRecord(raw);
  const contact = asRecord(record['contact']);
  return {
    ...pick(record, ['id', 'channel', 'state', 'threadKey', 'lastMessageAt', 'lastActivityAt', 'messageCount', 'agentId', 'supportConversationId', 'frustrationLevel', 'eventId', 'botPausedUntil']),
    contact: {
      user_id: contact['userId'],
      is_guest: contact['isGuest'],
      ...(mask ? {} : { name: contact['displayName'], handle: contact['handle'] }),
    },
    ...(mask ? {} : { agent_name: record['agentDisplayName'], last_message_preview: clip(record['lastMessagePreview'], PREVIEW_MAX) }),
  };
}

/** `GET /admin/inbox/threads/counters`, with chart-friendly series. */
export function projectInboxCounters(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const series = (value: unknown) => Object.entries(asRecord(value)).map(([label, count]) => ({ label, value: num(count) }));
  return {
    total: record['total'],
    by_state: series(record['byState']),
    by_channel: series(record['byChannel']),
    counted_at: record['countersAsOf'],
    ...(record['truncated'] === true ? { truncated: true } : {}),
  };
}

/** A comment of an Instagram post. */
export function projectInstagramComment(raw: unknown, mask: boolean): Record<string, unknown> {
  const record = asRecord(raw);
  const publicReply = asRecord(record['publicReply']);
  const privateReply = asRecord(record['privateReply']);
  return {
    comment_id: record['commentId'],
    ...pick(record, ['mediaId', 'parentId', 'commentedAt', 'hidden', 'automationId', 'privateReplyUnavailableReason', 'privateReplyExpiresAt']),
    ...(mask ? {} : { author: record['authorUsername'], text: clip(record['text'], COMMENT_MAX) }),
    public_reply: { status: publicReply['status'], origin: publicReply['origin'], sent_at: publicReply['sentAt'], ...(mask ? {} : { text: clip(publicReply['text'], COMMENT_MAX) }) },
    private_reply: { status: privateReply['status'], sent_at: privateReply['sentAt'] },
  };
}

/** One post with its comments, from `GET /admin/inbox/instagram/comments`. */
export function projectInstagramGroup(raw: unknown, mask: boolean): Record<string, unknown> {
  const record = asRecord(raw);
  const post = asRecord(record['post']);
  return {
    post: { ...pick(post, ['mediaId', 'permalink', 'publishedAt', 'commentCount', 'unansweredCount']), caption: clip(post['caption'], 150) },
    comments: asArray(record['comments']).map((c) => projectInstagramComment(c, mask)),
  };
}

/** `GET /admin/inbox/instagram/comments/overview`. */
export function projectInstagramOverview(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return { comments_access: record['commentsAccess'], unanswered: record['unansweredTotal'], total: record['commentTotal'] };
}

/** A support conversation of `GET /ai/handoff/conversations`: ids, channel and state only (no phone, no handle). */
export function projectHandoffConversation(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return { id: record['id'] ?? record['conversationId'], channel: record['channel'], state: record['state'] };
}
