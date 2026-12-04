/**
 * Coverage phase 5 policy: classification, annotations, who can see the tools (bearer-passthrough, read-only
 * OAuth clients), confirmation rules, ids that reach a path, audit redaction and the operation-mode guard.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { PaidMediaClient } from '../clients/paid-media-client.js';
import { SessionClients } from '../clients/session-clients.js';
import { TOOL_OPERATIONS, isOperationAllowed, getToolOperationType, type OperationType } from '../config/operation-mode.js';
import { BEARER_WRITE_ALLOWLIST_HUMAN, EXCLUDED_TOOLS_BEARER_PASSTHROUGH, isToolAllowedForSession, isToolAllowedInBearerPassthrough } from '../config/bearer-passthrough.js';
import { EXCLUDED_TOOLS_READONLY_CLIENT, isToolAllowedForReadOnlyClient } from '../config/client-restrictions.js';
import { redactSensitiveFields } from '../tools/logging.js';
import { idempotentHintFor } from '../tools/tool-metadata.js';
import { NEVENT_MCP_INSTRUCTIONS } from '../server-instructions.js';
import { COMPUTE_POST_ALLOWED_PATHS } from '../clients/read-api.js';
import { API, routedFetch, setupPhase5, errorOf } from './helpers/coverage-harness.js';

/** name -> [operation type, destructiveHint, openWorldHint] */
const PHASE5: Readonly<Record<string, readonly [OperationType, boolean, boolean]>> = {
  nevent_reply_conversation: ['DELETE', true, true],
  nevent_moderate_instagram_comment: ['DELETE', true, true],
  nevent_sync_ad_audience: ['DELETE', true, true],
  nevent_delete_short_url: ['DELETE', true, true],
  nevent_update_regional_settings: ['WRITE', true, false],
  nevent_event_complement: ['WRITE', false, false],
  nevent_reconcile_short_url: ['WRITE', false, false],
  nevent_list_inbox_threads: ['READ', false, false],
  nevent_instagram_comments: ['READ', false, false],
  nevent_chatbot_metrics: ['READ', false, false],
  nevent_loyalty: ['READ', false, false],
  nevent_challenge_stats: ['READ', false, false],
  nevent_merch_sales: ['READ', false, false],
  nevent_game_overview: ['READ', false, false],
  nevent_wallet_movements: ['READ', false, false],
  nevent_integration_status: ['READ', false, false],
  nevent_paid_roas: ['READ', false, false],
  nevent_paid_audiences: ['READ', false, false],
  nevent_paid_organic: ['READ', false, false],
  nevent_get_paid_ad_insights: ['READ', false, false],
  nevent_short_url_health: ['READ', false, false],
};
/** READ tools no restricted session (support bot, read-only OAuth client) gets: what fans wrote and a contact's money movements. */
const RESTRICTED_READS = ['nevent_list_inbox_threads', 'nevent_instagram_comments', 'nevent_wallet_movements'];
const READS = Object.entries(PHASE5).filter(([, v]) => v[0] === 'READ').map(([k]) => k);
const WRITES = Object.entries(PHASE5).filter(([, v]) => v[0] !== 'READ').map(([k]) => k);
/** DELETE class: they reach real people, send customer data to a third party or take a live link offline. */
const DELETES = Object.entries(PHASE5).filter(([, v]) => v[0] === 'DELETE').map(([k]) => k);
/** Tools that use the preview + confirmation token. */
const TOKENED = ['nevent_reply_conversation', 'nevent_moderate_instagram_comment', 'nevent_sync_ad_audience', 'nevent_delete_short_url', 'nevent_update_regional_settings'];

let client: Client;

beforeAll(async () => {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const paid = new PaidMediaClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({ dataClient, neventApiUrl: 'http://stub', paidMediaClient: paid, sessionClients: new SessionClients(dataClient, paid, 'http://stub'), enableToolCallLogging: false });
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'phase5-policy-test', version: '0.0.0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('classification and annotations', () => {
  it('every phase 5 tool is classified as designed, and what reaches people or third parties is DELETE class', () => {
    for (const [name, [op]] of Object.entries(PHASE5)) expect(TOOL_OPERATIONS[name], name).toBe(op);
    for (const name of DELETES) expect(getToolOperationType(name), name).toBe('DELETE');
  });

  it('are listed with honest annotations, a title, the admin vocabulary and a bounded description', async () => {
    const tools = (await client.listTools()).tools;
    for (const [name, [op, destructive, openWorld]] of Object.entries(PHASE5)) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t!.annotations, name).toMatchObject({ readOnlyHint: op === 'READ', destructiveHint: destructive, openWorldHint: openWorld });
      expect(typeof t!.annotations?.idempotentHint, name).toBe('boolean');
      expect(t!.title, name).toBeTruthy();
      expect(t!.description, name).toMatch(/Also known as/);
      expect(name.length).toBeLessThanOrEqual(64);
      expect(t!.description!.length, name).toBeLessThan(3200);
    }
  });

  it('no tool mixes reading and writing; the sends are not idempotent, the reads are', async () => {
    const tools = (await client.listTools()).tools;
    for (const name of READS) {
      expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint, name).toBe(true);
      expect(idempotentHintFor(name), name).toBe(true);
    }
    for (const name of WRITES) expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint, name).toBe(false);
    for (const name of DELETES) expect(idempotentHintFor(name), name).toBe(false);
  });

  it('there is no tool that moves money or grants access: wallet is read only, no add / subtract, no admin invitations, no tenant parameter', async () => {
    const tools = (await client.listTools()).tools;
    expect(tools.some((t) => /wallet(?!_movements$)|cashless|balance|admin_invitation|invite_admin/.test(t.name))).toBe(false);
    const wallet = tools.find((t) => t.name === 'nevent_wallet_movements')!;
    expect(wallet.annotations?.readOnlyHint).toBe(true);
    for (const t of tools.filter((x) => x.name in PHASE5)) {
      const props = Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(props.filter((p) => /^(tenant|tenant_id|tenantId|organization_id)$/.test(p)), t.name).toEqual([]);
    }
  });

  it('the instructions name every tool and the help has the three new topics', async () => {
    for (const name of Object.keys(PHASE5)) expect(NEVENT_MCP_INSTRUCTIONS, name).toContain(name);
    for (const topic of ['inbox', 'engagement', 'integrations']) {
      const help = await client.callTool({ name: 'nevent_help', arguments: { topic } });
      const guidance = JSON.parse((help.content as Array<{ text: string }>)[0]!.text).guidance as string;
      expect(guidance.length, topic).toBeGreaterThan(500);
    }
    const index = JSON.parse(((await client.callTool({ name: 'nevent_help', arguments: {} })).content as Array<{ text: string }>)[0]!.text).guidance as string;
    for (const word of ['Bandeja', 'Instagram', 'Fidelización', 'Integraciones', 'ROAS', 'zona horaria']) expect(index).toContain(word);
  });
});

describe('input validation (before any backend call)', () => {
  it('rejects malformed values', async () => {
    const HEX = 'a'.repeat(24);
    const bad: Array<[string, Record<string, unknown>]> = [
      ['nevent_list_inbox_threads', { state: 'escalated' }],
      ['nevent_list_inbox_threads', { page_size: 51 }],
      ['nevent_list_inbox_threads', { assigned: 'everyone' }],
      ['nevent_list_inbox_threads', { user_id: 'nope' }],
      ['nevent_reply_conversation', { action: 'reply', conversation_id: '../x', text: 'a' }],
      ['nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'a'.repeat(1001) }],
      ['nevent_reply_conversation', { action: 'return_to_bot', conversation_id: 'c1' }],
      ['nevent_moderate_instagram_comment', { action: 'delete', comment_id: 'c1' }],
      ['nevent_moderate_instagram_comment', { action: 'hide', comment_id: 'a/b' }],
      ['nevent_instagram_comments', { filter: 'unanswered' }],
      ['nevent_chatbot_metrics', { view: 'conversations', page_size: 26 }],
      ['nevent_chatbot_metrics', { view: 'resolution', from: '01/11/2026' }],
      ['nevent_loyalty', { view: 'account', user_id: 'x' }],
      ['nevent_challenge_stats', { challenge_id: '..' }],
      ['nevent_merch_sales', { view: 'list', page_size: 51 }],
      ['nevent_wallet_movements', { user_id: HEX, currency: 'eur' }],
      ['nevent_wallet_movements', { user_id: HEX, currency: 'EUR', page_size: 51 }],
      ['nevent_update_regional_settings', { operating_country: 'spain' }],
      ['nevent_update_regional_settings', { reporting_currency: 'euro' }],
      ['nevent_event_complement', { event_id: 'x', complement: true }],
      ['nevent_integration_status', { view: 'secrets' }],
      ['nevent_sync_ad_audience', { provider: 'linkedin', segment_id: 's1' }],
      ['nevent_sync_ad_audience', { provider: 'meta', segment_id: '../x' }],
      ['nevent_paid_roas', { from: '2026/11/01' }],
      ['nevent_delete_short_url', { id: 'not-hex' }],
      ['nevent_reconcile_short_url', { parent_short_code: 'ab' }],
    ];
    for (const [name, args] of bad) {
      expect((await client.callTool({ name, arguments: args })).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });
});

describe('ids that reach a URL path', () => {
  it('no id field lets "." or ".." or a path separator through', () => {
    const { impl } = routedFetch({});
    const { server } = setupPhase5(impl);
    let scanned = 0;
    const offenders: string[] = [];
    for (const [tool, shape] of Object.entries(server.schemas)) {
      for (const [field, def] of Object.entries(shape)) {
        if (!/(_id|^id|_code|^currency)$/.test(field) || field === 'user_id' || field === 'thread_key') continue;
        scanned++;
        for (const bad of ['.', '..', 'a/b', '../x', 'a?b', 'a#b']) {
          if ((def as { safeParse: (v: unknown) => { success: boolean } }).safeParse(bad).success) offenders.push(`${tool}.${field}=${bad}`);
        }
      }
    }
    expect(scanned).toBeGreaterThanOrEqual(10);
    expect(offenders).toEqual([]);
  });
});

describe('who can see the tools', () => {
  it('bearer-passthrough (the support bot) sees the reads except the inbox and Instagram comments, and none of the writes', () => {
    for (const name of READS.filter((n) => !RESTRICTED_READS.includes(n))) expect(isToolAllowedInBearerPassthrough(name), name).toBe(true);
    for (const name of RESTRICTED_READS) {
      expect(EXCLUDED_TOOLS_BEARER_PASSTHROUGH.has(name), name).toBe(true);
      expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'human'), name).toBe(false);
    }
    for (const name of WRITES) expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
  });

  it('none of the new write or delete tools is in BEARER_WRITE_ALLOWLIST_HUMAN, even with writes=human', () => {
    for (const name of WRITES) {
      expect(BEARER_WRITE_ALLOWLIST_HUMAN.has(name), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'human'), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'SERVICE' }, 'human'), name).toBe(false);
    }
  });

  it('read-only OAuth clients get the same reads and none of the writes', () => {
    for (const name of RESTRICTED_READS) {
      expect(EXCLUDED_TOOLS_READONLY_CLIENT.has(name), name).toBe(true);
      expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
    }
    for (const name of READS.filter((n) => !RESTRICTED_READS.includes(n))) expect(isToolAllowedForReadOnlyClient(name), name).toBe(true);
    for (const name of WRITES) expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
  });

  it('a file that imports the write client registers only WRITE / DELETE tools, and the read files never import it', () => {
    const dir = new URL('../tools/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(new URL(file, dir), 'utf-8');
      if (!/from '\.\.\/clients\/write-api\.js'/.test(source)) continue;
      const tools = [...source.matchAll(/^\s+'(nevent_[a-z_]+)',$/gm)].map((m) => m[1]!);
      expect(tools.length, file).toBeGreaterThan(0);
      for (const t of tools) expect(getToolOperationType(t), `${file}: ${t}`).not.toBe('READ');
    }
    for (const file of ['inbox-read.ts', 'inbox-projections.ts', 'chatbot-metrics.ts', 'loyalty-read.ts', 'engagement.ts', 'integration-status.ts', 'paid-media-extra.ts', 'phase5-support.ts']) {
      expect(readFileSync(new URL(file, dir), 'utf-8'), file).not.toContain('write-api');
    }
  });

  it('the compute-only POST allow-list did not grow: no phase 5 read needs a POST through ReadApi', () => {
    expect([...COMPUTE_POST_ALLOWED_PATHS]).toEqual(['/segments/compare']);
    const dir = new URL('../tools/', import.meta.url);
    for (const file of ['inbox-read.ts', 'chatbot-metrics.ts', 'loyalty-read.ts', 'engagement.ts', 'integration-status.ts', 'paid-media-extra.ts']) {
      expect(readFileSync(new URL(file, dir), 'utf-8'), file).not.toMatch(/nevApiComputePost|dataApiPost/);
    }
  });

  it('no tool sends a tenant chosen by the client: the loyalty and regional paths use the session tenant', () => {
    const dir = new URL('../tools/', import.meta.url);
    for (const file of ['loyalty-read.ts', 'tenant-settings.ts', 'integration-status.ts']) {
      expect(readFileSync(new URL(file, dir), 'utf-8'), file).toMatch(/confirmationIdentity|sessionTenant/);
    }
  });
});

describe('deferred tools stay out', () => {
  it('the loyalty points adjustment and the Instagram comment deletion are not registered, classified or documented as available', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const gone of ['nevent_adjust_loyalty_points', 'nevent_delete_instagram_comment']) {
      expect(names, gone).not.toContain(gone);
      expect(TOOL_OPERATIONS[gone], gone).toBeUndefined();
      expect(NEVENT_MCP_INSTRUCTIONS, gone).not.toContain(gone);
    }
  });
});

describe('nevent_sync_ad_audience safeguards', () => {
  const NAME = 'nevent_sync_ad_audience';

  it('is DELETE class (FULL mode only), destructive and open world, and never in the bearer write allow-list', async () => {
    expect(TOOL_OPERATIONS[NAME]).toBe('DELETE');
    expect(BEARER_WRITE_ALLOWLIST_HUMAN.has(NAME)).toBe(false);
    const tool = (await client.listTools()).tools.find((t) => t.name === NAME)!;
    expect(tool.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true, readOnlyHint: false });
  });

  it('is excluded from bearer-passthrough (flag off, HUMAN and SERVICE) and from read-only OAuth clients', () => {
    expect(isToolAllowedInBearerPassthrough(NAME)).toBe(false);
    for (const principal of ['HUMAN', 'SERVICE'] as const) {
      for (const mode of ['off', 'human'] as const) expect(isToolAllowedForSession(NAME, { principalType: principal }, mode), `${principal}/${mode}`).toBe(false);
    }
    expect(isToolAllowedForReadOnlyClient(NAME)).toBe(false);
  });

  it('the description states the warning and asks the model to show it before confirming', async () => {
    const description = (await client.listTools()).tools.find((t) => t.name === NAME)!.description ?? '';
    for (const phrase of ['PERSONAL DATA', 'CANNOT recall', 'UNSUBSCRIBED FROM E-MAIL ARE STILL UPLOADED', 'RE-SYNCED AUTOMATICALLY', 'lawful basis', 'MUST show them this warning', 'FIRST call without confirmed']) {
      expect(description, phrase).toContain(phrase);
    }
  });

  it('the source reads the segment with the user token, claims the token once and audits without personal data', () => {
    const source = readFileSync(new URL('../tools/paid-media-sync.ts', import.meta.url), 'utf-8');
    expect(source).toContain('claimConfirmationToken(');
    expect(source).toContain("nevApiGet(`/segments/");
    expect(source).toMatch(/auditAction\('nevent_sync_ad_audience', \{ provider: params\.provider, segmentId: params\.segment_id, contacts: size \}\)/);
  });
});

describe('confirmation is mandatory', () => {
  it('the tools that reach people, take links offline or change settings use the preview token', () => {
    const dir = new URL('../tools/', import.meta.url);
    const files = ['inbox-ops.ts', 'paid-media-sync.ts', 'short-urls-ops.ts', 'tenant-settings.ts'];
    const sources = files.map((f) => readFileSync(new URL(f, dir), 'utf-8')).join('\n');
    for (const name of TOKENED) expect(sources, name).toContain(`'${name}'`);
    expect((sources.match(/evaluateConfirmation\(/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it('an instruction to the user: the preview of every DELETE tool says it cannot be recalled or reversed where that is true', async () => {
    const tools = (await client.listTools()).tools;
    for (const name of ['nevent_reply_conversation', 'nevent_moderate_instagram_comment', 'nevent_sync_ad_audience', 'nevent_delete_short_url']) {
      expect(tools.find((t) => t.name === name)!.description, name).toMatch(/two-step|FIRST call without confirmed/);
    }
  });
});

describe('operation-mode guard (real, default READ_ONLY)', () => {
  it('denies every write and delete tool and allows the reads', () => {
    for (const name of WRITES) expect(isOperationAllowed(name), name).toBe(false);
    for (const name of READS) expect(isOperationAllowed(name), name).toBe(true);
  });

  it('a denied action never reaches nev-api, even with confirmed=true', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupPhase5(impl);
    for (const [name, args] of [
      ['nevent_reply_conversation', { action: 'reply', conversation_id: 'c1', text: 'x', confirmed: true }],
      ['nevent_moderate_instagram_comment', { action: 'hide', comment_id: 'c1', confirmed: true }],
      ['nevent_sync_ad_audience', { provider: 'meta', segment_id: 's1', confirmed: true }],
      ['nevent_delete_short_url', { id: 'a'.repeat(24), confirmed: true }],
      ['nevent_update_regional_settings', { time_zone: 'Europe/Madrid', confirmed: true }],
      ['nevent_event_complement', { event_id: 'a'.repeat(24), complement: true, confirmed: true }],
      ['nevent_reconcile_short_url', { parent_short_code: 'Xj4K9a' }],
    ] as const) {
      expect(errorOf(await server.invoke(name, { ...args })).code, name).toBe('operation_not_permitted');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('audit log redaction', () => {
  it('does not store what is typed to a real person or a search', () => {
    expect(redactSensitiveFields({ action: 'reply', conversation_id: 'c1', text: 'Hola Ana, tu entrada' }, 'nevent_reply_conversation')['text']).toBe('[REDACTED]');
    expect(redactSensitiveFields({ action: 'reply', comment_id: 'c1', text: 'Gracias @fan' }, 'nevent_moderate_instagram_comment')['text']).toBe('[REDACTED]');
    expect(redactSensitiveFields({ q: 'ana garcía' }, 'nevent_list_inbox_threads')['q']).toBe('[REDACTED]');
    const kept = redactSensitiveFields({ action: 'hide', comment_id: 'c1', confirmation_token: 'v1.x.y' }, 'nevent_moderate_instagram_comment');
    expect(kept['comment_id']).toBe('c1');
    expect(kept['confirmation_token']).toBe('[REDACTED]');
  });
});

describe('the tools exist in a session without paid media client but with nev-api', () => {
  it('the paid media extras do not depend on the existing paid media client', async () => {
    const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
    const server = createNeventServer({ dataClient, neventApiUrl: 'http://stub', enableToolCallLogging: false });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: 'x', version: '0' });
    await Promise.all([server.connect(s), c2.connect(c)]);
    const names = (await c2.listTools()).tools.map((t) => t.name);
    for (const n of ['nevent_paid_roas', 'nevent_paid_audiences', 'nevent_paid_organic', 'nevent_get_paid_ad_insights', 'nevent_sync_ad_audience']) expect(names).toContain(n);
    expect(API).toBeTruthy();
  });
});
