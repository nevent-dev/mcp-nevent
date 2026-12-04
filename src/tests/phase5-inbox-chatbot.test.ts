/**
 * Coverage phase 5: inbox, Instagram comments, chatbot metrics.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { API, routedFetch, setupPhase5, parse, errorOf, status, previewThenConfirm, tokenOf } from './helpers/coverage-harness.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const THREAD = {
  id: 't1',
  channel: 'WHATSAPP',
  state: 'ESCALATED',
  threadKey: 'wa:34600111222',
  contact: { userId: 'u1', displayName: 'Ana García', isGuest: false, handle: '@ana' },
  lastMessagePreview: 'Hola, quiero cambiar mi entrada. Mi email es ana@example.com',
  lastMessageAt: '2026-12-03T10:00:00Z',
  messageCount: 4,
  supportConversationId: 'c1',
  agentDisplayName: 'Marta',
};

describe('nevent_list_inbox_threads', () => {
  it('lists threads with the allow-listed fields and passes the filters', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/inbox/threads`]: { items: [THREAD], nextCursor: 'abc', truncated: false } });
    const { server } = setupPhase5(impl);
    const out = parse(await server.invoke('nevent_list_inbox_threads', { state: 'ESCALATED', assigned: 'none', page_size: 10 })) as Json;
    expect(calls[0]!.url.searchParams.get('state')).toBe('ESCALATED');
    expect(calls[0]!.url.searchParams.get('assigned')).toBe('none');
    expect(calls[0]!.url.searchParams.get('pageSize')).toBe('10');
    expect(out['threads'][0]).toMatchObject({ id: 't1', channel: 'WHATSAPP', state: 'ESCALATED', threadKey: 'wa:34600111222', supportConversationId: 'c1' });
    expect(out['threads'][0]['contact']).toMatchObject({ user_id: 'u1', name: 'Ana García', handle: '@ana' });
    expect(out['next_cursor']).toBe('abc');
  });

  it('drops names, handles and message text in a restricted (or undetermined) session', async () => {
    const { impl } = routedFetch({ [`GET ${API}/admin/inbox/threads`]: { items: [THREAD] } });
    const { server } = setupPhase5(impl, undefined, true);
    const text = JSON.stringify(parse(await server.invoke('nevent_list_inbox_threads', {})));
    expect(text).not.toMatch(/Ana|@ana|entrada|ana@example|Marta/);
    expect(text).toContain('wa:34600111222');
  });

  it('counters are chart-ready label/value rows', async () => {
    const { impl } = routedFetch({ [`GET ${API}/admin/inbox/threads/counters`]: { total: 9, byState: { BOT: 5, ESCALATED: 4 }, byChannel: { WEB: 9 }, countersAsOf: 'x' } });
    const { server } = setupPhase5(impl);
    const out = parse(await server.invoke('nevent_list_inbox_threads', { view: 'counters' })) as Json;
    expect(out['by_state']).toEqual([{ label: 'BOT', value: 5 }, { label: 'ESCALATED', value: 4 }]);
  });

  it('rejects thread-only params on counters and a cursor together with a search', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_list_inbox_threads', { view: 'counters', page_size: 5 })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_list_inbox_threads', { q: 'ana', cursor: 'abc' })).code).toBe('cursor_with_search');
    expect(calls).toHaveLength(0);
  });

  it('maps INBOX_NOT_AVAILABLE through the standard error path', async () => {
    const { impl } = routedFetch({ [`GET ${API}/admin/inbox/threads`]: status(404, { code: 'INBOX_NOT_AVAILABLE', message: 'not available' }) });
    const { server } = setupPhase5(impl);
    expect((await server.invoke('nevent_list_inbox_threads', {})) as { isError?: boolean }).toMatchObject({ isError: true });
  });
});

describe('nevent_reply_conversation', () => {
  const human = [{ id: 'c1', channel: 'WHATSAPP', state: 'HUMAN', waId: '34600111222' }];

  it('reply: the first call sends nothing and shows the text, channel and consequence', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/ai/handoff/conversations`]: human });
    const { server } = setupPhase5(impl);
    const error = errorOf(await server.invoke('nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'Claro, te lo cambiamos hoy.' }));
    expect(error.code).toBe('confirmation_required');
    expect(error.message).toContain('Claro, te lo cambiamos hoy.');
    expect(error.message).toContain('WHATSAPP');
    expect(error.message).toContain('cannot be recalled');
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(calls[0]!.url.searchParams.get('state')).toBe('HUMAN');
  });

  it('reply: confirmed with the token POSTs the text to the conversation and never leaks the phone', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/ai/handoff/conversations`]: human, [`POST ${API}/ai/handoff/conversations/c1/reply`]: { outcome: 'SENT' } });
    const { server } = setupPhase5(impl);
    const out = parse(await previewThenConfirm(server, 'nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'Hola' })) as Json;
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ text: 'Hola' });
    expect(out).toMatchObject({ done: true, action: 'reply', outcome: 'SENT' });
    expect(JSON.stringify(out)).not.toContain('34600111222');
  });

  it('confirmed without a token (or with another text) does not send', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/ai/handoff/conversations`]: human });
    const { server } = setupPhase5(impl);
    const token = tokenOf(await server.invoke('nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'A' }))!;
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'A', confirmed: true })).message).toContain('confirmation_token');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'B', confirmed: true, confirmation_token: token })).code).toBe('confirmation_required');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('reply and resolve refuse a conversation that is not in HUMAN state', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/ai/handoff/conversations`]: [] });
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'reply', conversation_id: 'c9', text: 'x' })).code).toBe('conversation_not_human');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'resolve', conversation_id: 'c9' })).code).toBe('conversation_not_human');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  const open = (rows: Json[]) => (url: URL) => ({ items: url.searchParams.get('state') === 'ESCALATED' ? rows : [] });
  const webThread = { threadKey: 'th-1', channel: 'WEB', state: 'ESCALATED', supportConversationId: 'c1', contact: { displayName: 'Ana García' }, lastMessagePreview: 'Necesito ayuda' };
  const igThread = { threadKey: 'ig-key', channel: 'INSTAGRAM', state: 'ESCALATED', supportConversationId: 'ig1', contact: { displayName: 'Luis' }, lastMessagePreview: 'hola' };

  it('takeover: the thread is read first (channel and state come from Nevent), shown with the contact as initials, and the path depends on the real channel', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/admin/inbox/threads`]: open([webThread, igThread]),
      [`POST ${API}/ai/handoff/takeover`]: { conversationId: 'c1' },
      [`POST ${API}/ai/handoff/conversations/ig1/takeover`]: { conversationId: 'ig1', state: 'HUMAN' },
    });
    const { server } = setupPhase5(impl);
    const preview = errorOf(await server.invoke('nevent_reply_conversation', { action: 'takeover', thread_key: 'th-1' }));
    expect(preview.message).toContain('A. G.');
    expect(preview.message).toContain('Necesito ayuda');
    expect(preview.message).not.toContain('Ana García');
    const web = parse(await previewThenConfirm(server, 'nevent_reply_conversation', { action: 'takeover', thread_key: 'th-1' })) as Json;
    expect(calls.find((c) => c.url.pathname === '/ai/handoff/takeover')!.body).toEqual({ threadId: 'th-1' });
    expect(web['conversation_id']).toBe('c1');
    await previewThenConfirm(server, 'nevent_reply_conversation', { action: 'takeover', conversation_id: 'ig1' });
    expect(calls.some((c) => c.url.pathname === '/ai/handoff/conversations/ig1/takeover')).toBe(true);
  });

  it('takeover refuses an unknown or already-human thread and a channel that does not match, without any POST', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/inbox/threads`]: open([webThread]) });
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'takeover', thread_key: 'nope' })).code).toBe('thread_not_found');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'takeover', thread_key: 'th-1', channel: 'WHATSAPP' })).code).toBe('channel_mismatch');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'takeover', thread_key: 'th-1', conversation_id: 'c1' })).code).toBe('thread_selector_required');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('a confirmation works once: replaying the same confirmed call does not send again', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/ai/handoff/conversations`]: human, [`POST ${API}/ai/handoff/conversations/c1/reply`]: { outcome: 'SENT' } });
    const { server } = setupPhase5(impl);
    const args = { action: 'reply', conversation_id: 'c1', text: 'Hola' };
    const token = tokenOf(await server.invoke('nevent_reply_conversation', args))!;
    expect((parse(await server.invoke('nevent_reply_conversation', { ...args, confirmed: true, confirmation_token: token })) as Json)['done']).toBe(true);
    expect(errorOf(await server.invoke('nevent_reply_conversation', { ...args, confirmed: true, confirmation_token: token })).code).toBe('confirmation_already_used');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('validates the parameters of each action before any call', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'reply', conversation_id: 'c1' })).code).toBe('text_required');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'resolve', conversation_id: 'c1', text: 'x' })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'resolve' })).code).toBe('conversation_id_required');
    expect(errorOf(await server.invoke('nevent_reply_conversation', { action: 'takeover', channel: 'WEB' })).code).toBe('thread_selector_required');
    expect(calls).toHaveLength(0);
  });

  it('a reply that times out or fails with 5xx answers outcome_unknown', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/handoff/conversations`]: human, [`POST ${API}/ai/handoff/conversations/c1/reply`]: status(502, { outcome: 'SEND_FAILED' }) });
    const { server } = setupPhase5(impl);
    expect(errorOf(await previewThenConfirm(server, 'nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'Mensaje que no llega' })).code).toBe('outcome_unknown');
  });
});

describe('restricted inbox sessions', () => {
  it('a search or a contact filter is refused instead of revealing through the results what the mask hides', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/inbox/threads`]: { items: [] } });
    const { server } = setupPhase5(impl, undefined, true);
    expect(errorOf(await server.invoke('nevent_list_inbox_threads', { q: 'juan' })).code).toBe('not_available_in_restricted_session');
    expect(errorOf(await server.invoke('nevent_list_inbox_threads', { user_id: 'a'.repeat(24) })).code).toBe('not_available_in_restricted_session');
    expect(calls).toHaveLength(0);
  });
});

describe('Instagram comments', () => {
  const comment = (over: Json = {}): Json => ({
    commentId: 'cm1', mediaId: 'm1', authorUsername: 'fan_one', text: 'Cuándo abren puertas?', commentedAt: '2026-12-03T09:00:00Z', hidden: false,
    publicReply: { status: 'NONE' }, privateReply: { status: 'NONE' }, ...over,
  });
  const list = (comments: Json[]) => ({ groups: [{ post: { mediaId: 'm1', caption: 'Cartel', commentCount: 1, unansweredCount: 1 }, comments }] });

  it('lists comments grouped by post and masks the public text in a restricted session', async () => {
    const { impl } = routedFetch({ [`GET ${API}/admin/inbox/instagram/comments`]: { ...list([comment()]), nextCursor: 'n1' } });
    const open = parse(await setupPhase5(impl).server.invoke('nevent_instagram_comments', {})) as Json;
    expect(open['posts'][0]['comments'][0]).toMatchObject({ comment_id: 'cm1', author: 'fan_one', text: 'Cuándo abren puertas?' });
    expect(open['next_cursor']).toBe('n1');
    const masked = JSON.stringify(parse(await setupPhase5(impl, undefined, true).server.invoke('nevent_instagram_comments', {})));
    expect(masked).not.toMatch(/fan_one|puertas/);
  });

  it('overview and the inapplicable-param rule', async () => {
    const { impl } = routedFetch({ [`GET ${API}/admin/inbox/instagram/comments/overview`]: { commentsAccess: 'OK', unansweredTotal: 3, commentTotal: 40 } });
    const { server } = setupPhase5(impl);
    expect(parse(await server.invoke('nevent_instagram_comments', { view: 'overview' }))).toMatchObject({ unanswered: 3, total: 40 });
    expect(errorOf(await server.invoke('nevent_instagram_comments', { view: 'overview', filter: 'HIDDEN' })).code).toBe('param_not_applicable');
  });

  it('moderation: the preview shows the comment and the text, nothing is sent until the token comes back', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/admin/inbox/instagram/comments`]: list([comment()]),
      [`POST ${API}/admin/inbox/instagram/comments/cm1/reply`]: comment({ publicReply: { status: 'SENT' } }),
    });
    const { server } = setupPhase5(impl);
    const error = errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'reply', comment_id: 'cm1', text: 'A las 22:00' }));
    expect(error.message).toContain('Cuándo abren puertas?');
    expect(error.message).toContain('A las 22:00');
    expect(error.message).toContain('PUBLIC');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    const out = parse(await previewThenConfirm(server, 'nevent_moderate_instagram_comment', { action: 'reply', comment_id: 'cm1', text: 'A las 22:00' })) as Json;
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ text: 'A las 22:00' });
    expect(out).toMatchObject({ done: true, action: 'reply' });
  });

  it('private reply queued over the hourly cap is reported as accepted, not as sent; hide and show take no body', async () => {
    const queued = routedFetch({
      [`GET ${API}/admin/inbox/instagram/comments`]: list([comment()]),
      [`POST ${API}/admin/inbox/instagram/comments/cm1/private-reply`]: status(202, { code: 'PRIVATE_REPLY_QUEUED' }),
    });
    const out = parse(await previewThenConfirm(setupPhase5(queued.impl).server, 'nevent_moderate_instagram_comment', { action: 'private_reply', comment_id: 'cm1', text: 'Te escribo' })) as Json;
    expect(out).toMatchObject({ done: true, http_status: 202, code: 'PRIVATE_REPLY_QUEUED' });
    expect(out['note']).toContain('not confirmed');

    const hide = routedFetch({ [`GET ${API}/admin/inbox/instagram/comments`]: list([comment()]), [`POST ${API}/admin/inbox/instagram/comments/cm1/hide`]: comment({ hidden: true }) });
    await previewThenConfirm(setupPhase5(hide.impl).server, 'nevent_moderate_instagram_comment', { action: 'hide', comment_id: 'cm1' });
    expect(hide.calls.find((c) => c.method === 'POST')!.body).toBeUndefined();
  });

  it('refuses a public reply on an answered comment and a private reply that is not possible any more', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/inbox/instagram/comments`]: list([comment({ commentId: 'a1', publicReply: { status: 'SENT' } }), comment({ commentId: 'e1', privateReplyUnavailableReason: 'EXPIRED' })]) });
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'reply', comment_id: 'a1', text: 'x' })).code).toBe('public_reply_already_sent');
    expect(errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'private_reply', comment_id: 'e1', text: 'x' })).code).toBe('private_reply_unavailable');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('refuses a public reply on a hidden comment, show on a visible one and an unknown comment', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/inbox/instagram/comments`]: list([comment({ commentId: 'h1', hidden: true }), comment()]) });
    const { server } = setupPhase5(impl);
    expect(errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'reply', comment_id: 'h1', text: 'x' })).code).toBe('comment_hidden');
    expect(errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'show', comment_id: 'cm1' })).code).toBe('comment_not_hidden');
    expect(errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'hide', comment_id: 'nope' })).code).toBe('comment_not_found');
    expect(errorOf(await server.invoke('nevent_moderate_instagram_comment', { action: 'reply', comment_id: 'cm1' })).code).toBe('text_required');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });
});

describe('nevent_chatbot_metrics', () => {
  it('resolution: chart-ready outcomes and reasons', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/admin/support-chatbot/feedback/metrics`]: {
        finishedConversations: 20,
        outcomes: [{ outcome: 'BOT_RESOLVED', count: 12, percent: 60 }, { outcome: 'TEAM_HANDLED', count: 8, percent: 40 }],
        answerFeedback: { positive: 5, negative: 1 },
        reasons: [{ reason: 'OUTDATED', answerCount: 2, automaticCount: 0 }],
      },
    });
    const { server } = setupPhase5(impl);
    const out = parse(await server.invoke('nevent_chatbot_metrics', { view: 'resolution', from: '2026-11-01', to: '2026-11-30', channel: 'WEB' })) as Json;
    expect(out['outcomes'][0]).toMatchObject({ label: 'BOT_RESOLVED', value: 12 });
    expect(out['bad_answer_reasons'][0]).toMatchObject({ label: 'OUTDATED', value: 2 });
    expect(calls[0]!.url.searchParams.get('channel')).toBe('WEB');
  });

  it('sales_links: clicks by event, and WEB is refused before any call', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/support-chatbot/sales-links/metrics`]: { totalExposures: 40, totalClicks: 9, events: [{ eventId: 'e1', shortCode: 'Ab12Cd', exposures: 40, clicks: 9 }] } });
    const { server } = setupPhase5(impl);
    expect((parse(await server.invoke('nevent_chatbot_metrics', { view: 'sales_links' })) as Json)['clicks_by_event'][0]).toMatchObject({ label: 'Ab12Cd', value: 9 });
    const before = calls.length;
    expect(errorOf(await server.invoke('nevent_chatbot_metrics', { view: 'sales_links', channel: 'WEB' })).code).toBe('channel_not_supported');
    expect(calls).toHaveLength(before);
  });

  it('conversations: masks the e-mail, drops phone and preview, caps the size; refused in restricted sessions', async () => {
    const rows = [{ threadId: 't1', userId: 'u1', userName: 'Ana', userEmail: 'ana@example.com', userPhone: '+34600111222', messageCount: 3, lastMessagePreview: 'secreto', firstMessageAt: 'a', lastMessageAt: 'b' }];
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/support-chatbot/conversations`]: rows });
    const out = parse(await setupPhase5(impl).server.invoke('nevent_chatbot_metrics', { view: 'conversations', page_size: 5 })) as Json;
    expect(out['conversations'][0]).toMatchObject({ thread_id: 't1', email: 'a***@example.com' });
    expect(JSON.stringify(out)).not.toMatch(/ana@example|600111222|secreto/);
    expect(calls[0]!.url.searchParams.get('size')).toBe('5');
    const restricted = routedFetch({ [`GET ${API}/admin/support-chatbot/conversations`]: rows });
    expect(errorOf(await setupPhase5(restricted.impl, undefined, true).server.invoke('nevent_chatbot_metrics', { view: 'conversations' })).code).toBe('not_available_in_restricted_session');
    expect(restricted.calls).toHaveLength(0);
  });

  it('aggregate views stay available to restricted sessions; params that do not apply are rejected', async () => {
    const { impl } = routedFetch({ [`GET ${API}/admin/support-chatbot/feedback/metrics`]: { finishedConversations: 0, outcomes: [] } });
    const { server } = setupPhase5(impl, undefined, true);
    expect((parse(await server.invoke('nevent_chatbot_metrics', { view: 'resolution' })) as Json)['finished_conversations']).toBe(0);
    expect(errorOf(await server.invoke('nevent_chatbot_metrics', { view: 'resolution', page: 1 })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_chatbot_metrics', { view: 'resolution', from: '2026-12-02', to: '2026-12-01' })).code).toBe('invalid_range');
  });
});
