/**
 * Coverage phase 3 policy: classification, annotations, who can see the tools (bearer-passthrough,
 * read-only OAuth clients), the confirmation rules, the audit log and the operation-mode guard.
 */

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { BaseClient } from '../clients/base-client.js';
import { TOOL_OPERATIONS, isOperationAllowed, getToolOperationType, type OperationType } from '../config/operation-mode.js';
import {
  BEARER_WRITE_ALLOWLIST_HUMAN,
  EXCLUDED_TOOLS_BEARER_PASSTHROUGH,
  isToolAllowedForSession,
  isToolAllowedInBearerPassthrough,
} from '../config/bearer-passthrough.js';
import { EXCLUDED_TOOLS_READONLY_CLIENT, isToolAllowedForReadOnlyClient } from '../config/client-restrictions.js';
import { redactSensitiveFields } from '../tools/logging.js';
import { idempotentHintFor } from '../tools/tool-metadata.js';
import { NEVENT_MCP_INSTRUCTIONS } from '../server-instructions.js';
import { COMPUTE_POST_ALLOWED_PATHS } from '../clients/read-api.js';
import { API, routedFetch, setupChannels, errorOf, jsonResponse } from './helpers/coverage-harness.js';

/** name -> [operation type, destructiveHint, openWorldHint] */
const PHASE3: Readonly<Record<string, readonly [OperationType, boolean, boolean]>> = {
  nevent_send_push: ['DELETE', true, true],
  nevent_resend_sms: ['DELETE', true, true],
  nevent_submit_whatsapp_template: ['DELETE', true, true],
  nevent_manage_whatsapp_template: ['WRITE', true, false],
  nevent_review_registrations: ['WRITE', true, false],
  nevent_list_whatsapp_templates: ['READ', false, false],
  nevent_preview_channel_send: ['READ', false, false],
  nevent_newsletter_stats: ['READ', false, false],
  nevent_sending_setup: ['READ', false, false],
  nevent_list_registrations: ['READ', false, false],
};
/** READ tools no restricted session (support bot, read-only OAuth client) gets: a list of people. */
const RESTRICTED_READS = ['nevent_list_registrations'];
const READS = Object.entries(PHASE3).filter(([k, v]) => v[0] === 'READ' && !RESTRICTED_READS.includes(k)).map(([k]) => k);
const WRITES = Object.entries(PHASE3).filter(([, v]) => v[0] !== 'READ').map(([k]) => k);
/** The tools that reach real people or Meta: confirmation is mandatory and FULL mode only. */
const SENDS = ['nevent_send_push', 'nevent_resend_sms', 'nevent_submit_whatsapp_template'];

const HEX = 'a'.repeat(24);

let client: Client;

beforeAll(async () => {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({ dataClient, neventApiUrl: 'http://stub', enableToolCallLogging: false });
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'channels-policy-test', version: '0.0.0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('classification and annotations', () => {
  it('every phase 3 tool is classified as designed', () => {
    for (const [name, [op]] of Object.entries(PHASE3)) expect(TOOL_OPERATIONS[name], name).toBe(op);
  });

  it('anything that sends to people or to Meta is DELETE class, the rest of the writes are WRITE', () => {
    for (const name of SENDS) expect(getToolOperationType(name), name).toBe('DELETE');
    expect(getToolOperationType('nevent_manage_whatsapp_template')).toBe('WRITE');
    expect(getToolOperationType('nevent_review_registrations')).toBe('WRITE');
  });

  it('are listed with honest annotations, a title and the admin vocabulary', async () => {
    const tools = (await client.listTools()).tools;
    for (const [name, [op, destructive, openWorld]] of Object.entries(PHASE3)) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t!.annotations, name).toMatchObject({ readOnlyHint: op === 'READ', destructiveHint: destructive, openWorldHint: openWorld });
      expect(typeof t!.annotations?.idempotentHint, name).toBe('boolean');
      expect(t!.title, name).toBeTruthy();
      expect(t!.description, name).toMatch(/Also known as/);
      expect(name.length).toBeLessThanOrEqual(64);
    }
  });

  it('descriptions are not instructions to the model about secrets, and the money-moving tools stay out', async () => {
    const tools = (await client.listTools()).tools;
    expect(tools.some((t) => /wallet(?!_movements$)|cashless|balance|admin_invitation/.test(t.name))).toBe(false);
    for (const name of Object.keys(PHASE3)) {
      expect(tools.find((t) => t.name === name)!.description!.length, name).toBeLessThan(2600);
    }
  });

  it('no tool mixes reading and writing, and none of the send tools is idempotent', async () => {
    const tools = (await client.listTools()).tools;
    for (const name of READS.concat(RESTRICTED_READS)) expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint, name).toBe(true);
    for (const name of WRITES) expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint, name).toBe(false);
    for (const name of WRITES) expect(idempotentHintFor(name), name).toBe(false);
    for (const name of READS) expect(idempotentHintFor(name), name).toBe(true);
  });

  it('the three sends are in the instructions with the confirmation rule, and the help has a channels topic', async () => {
    for (const name of Object.keys(PHASE3)) expect(NEVENT_MCP_INSTRUCTIONS).toContain(name);
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('confirmed=true');
    const help = await client.callTool({ name: 'nevent_help', arguments: { topic: 'channels' } });
    const guidance = JSON.parse((help.content as Array<{ text: string }>)[0]!.text).guidance as string;
    for (const name of Object.keys(PHASE3)) expect(guidance, name).toContain(name);
    const index = await client.callTool({ name: 'nevent_help', arguments: {} });
    const indexText = JSON.parse((index.content as Array<{ text: string }>)[0]!.text).guidance as string;
    for (const word of ['WhatsApp', 'Push', 'SMS', 'Newsletters', 'Registros', 'Envío de emails']) expect(indexText).toContain(word);
  });
});

describe('input validation (before any backend call)', () => {
  it('rejects malformed values', async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['nevent_send_push', { title: 'x'.repeat(66), message: 'm' }],
      ['nevent_send_push', { title: 't', message: 'm'.repeat(501) }],
      ['nevent_send_push', { title: 't', message: 'm', deeplink: '/admin' }],
      ['nevent_send_push', { title: 't', message: 'm', deeplink: '/event/xyz/lineup' }],
      ['nevent_send_push', { title: 't', message: 'm', external_url: 'http://insecure.example.com' }],
      ['nevent_send_push', { title: 't', message: 'm', confirmed: 'yes' }],
      ['nevent_resend_sms', { campaign_id: 'a/b', target: 'FAILED' }],
      ['nevent_resend_sms', { campaign_id: 'c1', target: 'ALL' }],
      ['nevent_preview_channel_send', { kind: 'email_blast' }],
      ['nevent_manage_whatsapp_template', { action: 'create', template_name: 'Has Spaces', language: 'es', category: 'UTILITY', body_text: 'x' }],
      ['nevent_manage_whatsapp_template', { action: 'create', template_name: 'ok', language: 'spanish', category: 'UTILITY', body_text: 'x' }],
      ['nevent_manage_whatsapp_template', { action: 'create', template_name: 'ok', language: 'es', category: 'AUTHENTICATION', body_text: 'x' }],
      ['nevent_manage_whatsapp_template', { action: 'create', template_name: 'ok', language: 'es', category: 'UTILITY', body_text: 'x'.repeat(1025) }],
      ['nevent_manage_whatsapp_template', { action: 'update', template_id: '../x', body_text: 'x' }],
      ['nevent_manage_whatsapp_template', { action: 'update', template_id: 't', buttons: [{ type: 'COPY_CODE', text: 'c' }] }],
      ['nevent_manage_whatsapp_template', { action: 'update', template_id: 't', buttons: [{ type: 'URL', text: 'x'.repeat(26), url: 'https://e.es' }] }],
      ['nevent_manage_whatsapp_template', { action: 'update', template_id: 't', buttons: [{ type: 'URL', text: 'Ver', url: 'https://example.com/{{code}}' }] }],
      ['nevent_manage_whatsapp_template', { action: 'update', template_id: 't', variable_examples: { 'bad key!': 'x' } }],
      ['nevent_manage_whatsapp_template', { action: 'purge', template_id: 't' }],
      ['nevent_submit_whatsapp_template', { template_id: 'a b' }],
      ['nevent_list_whatsapp_templates', { view: 'pricing', start_date: '01/11/2026', end_date: '2026-11-30' }],
      ['nevent_list_whatsapp_templates', { view: 'pricing', granularity: 'HALF_HOUR' }],
      ['nevent_list_whatsapp_templates', { view: 'pricing', dimensions: ['PHONE'] }],
      ['nevent_list_whatsapp_templates', { view: 'list', page_size: 51 }],
      ['nevent_newsletter_stats', { view: 'subscribers', newsletter_id: 'n1' }],
      ['nevent_newsletter_stats', { view: 'traffic', newsletter_id: 'n1', days: 366 }],
      ['nevent_sending_setup', { view: 'domain', domain_id: 'a/b' }],
      ['nevent_list_registrations', { state: 'PENDING' }],
      ['nevent_list_registrations', { limit: 51 }],
      ['nevent_review_registrations', { action: 'approve', purchase_ids: [] }],
      ['nevent_review_registrations', { action: 'approve', purchase_ids: ['not-hex'] }],
      ['nevent_review_registrations', { action: 'approve', purchase_ids: Array.from({ length: 26 }, () => HEX) }],
      ['nevent_review_registrations', { action: 'refund', purchase_ids: [HEX] }],
    ];
    for (const [name, args] of bad) {
      expect((await client.callTool({ name, arguments: args })).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });

  it('accepts example keys in any case, as nev-api does', async () => {
    const r = await client.callTool({ name: 'nevent_manage_whatsapp_template', arguments: { action: 'update', template_id: 't', variable_examples: { firstName: 'Ana', '1': 'x' } } });
    expect(JSON.stringify(r.content)).not.toMatch(/Invalid arguments|Variable names/);
  });

  it('accepts the documented fixed push destinations and an event line-up', async () => {
    // Reaches the (stubbed, unreachable) backend: a network error, not a validation error.
    for (const deeplink of ['/home', '/chatbot', `/event/${HEX}/lineup`]) {
      const r = await client.callTool({ name: 'nevent_send_push', arguments: { title: 't', message: 'm', deeplink } });
      expect(JSON.stringify(r.content)).not.toMatch(/Invalid arguments|invalid_union|Must be one of/);
    }
  });
});

describe('ids that reach a URL path', () => {
  it('no id field of the phase 3 tools lets "." or ".." or a path separator through', () => {
    const { impl } = routedFetch({});
    const { server } = setupChannels(impl);
    let scanned = 0;
    const offenders: string[] = [];
    for (const [tool, shape] of Object.entries(server.schemas)) {
      for (const [field, def] of Object.entries(shape)) {
        if (!/_id$/.test(field)) continue;
        scanned++;
        for (const bad of ['.', '..', 'a/b', '../x', 'a?b', 'a#b']) {
          if ((def as { safeParse: (v: unknown) => { success: boolean } }).safeParse(bad).success) offenders.push(`${tool}.${field}=${bad}`);
        }
      }
    }
    expect(scanned).toBeGreaterThanOrEqual(7);
    expect(offenders).toEqual([]);
  });
});

describe('who can see the tools', () => {
  it('bearer-passthrough sees the 4 READ tools that return no people and none of the writes or sends', () => {
    for (const name of READS) expect(isToolAllowedInBearerPassthrough(name), name).toBe(true);
    for (const name of WRITES) expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
  });

  it('no phase 3 write or send tool is in BEARER_WRITE_ALLOWLIST_HUMAN, so not even a HUMAN session with writes=human gets it', () => {
    for (const name of WRITES) {
      expect(BEARER_WRITE_ALLOWLIST_HUMAN.has(name), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'human'), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'SERVICE' }, 'human'), name).toBe(false);
    }
    for (const name of READS) expect(isToolAllowedForSession(name, { principalType: 'SERVICE' }, 'off'), name).toBe(true);
  });

  it('the list of registrants is hidden from the support bot and from read-only OAuth clients', () => {
    for (const name of RESTRICTED_READS) {
      expect(EXCLUDED_TOOLS_BEARER_PASSTHROUGH.has(name), name).toBe(true);
      expect(EXCLUDED_TOOLS_READONLY_CLIENT.has(name), name).toBe(true);
      expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'off'), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'human'), name).toBe(false);
      expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
    }
  });

  it('read-only OAuth clients (fail-closed) get only the READ ones that return no people', () => {
    for (const name of READS) expect(isToolAllowedForReadOnlyClient(name), name).toBe(true);
    for (const name of WRITES) expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
  });

  it('a file that imports the write client registers only WRITE / DELETE tools, and the phase 3 read files never import it', () => {
    const dir = new URL('../tools/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(new URL(file, dir), 'utf-8');
      if (!/from '\.\.\/clients\/write-api\.js'/.test(source)) continue;
      const tools = [...source.matchAll(/^\s+'(nevent_[a-z_]+)',$/gm)].map((m) => m[1]!);
      expect(tools.length, file).toBeGreaterThan(0);
      for (const t of tools) expect(getToolOperationType(t), `${file}: ${t}`).not.toBe('READ');
    }
    for (const file of ['whatsapp-templates-read.ts', 'channel-preview.ts', 'newsletters.ts', 'sending-setup.ts', 'registrations-read.ts', 'channel-projections.ts']) {
      expect(readFileSync(new URL(file, dir), 'utf-8'), file).not.toContain('write-api');
    }
  });

  it('the compute-only POST allow-list did not grow: no phase 3 read needs a POST', () => {
    expect([...COMPUTE_POST_ALLOWED_PATHS]).toEqual(['/segments/compare']);
    const dir = new URL('../tools/', import.meta.url);
    for (const file of ['whatsapp-templates-read.ts', 'channel-preview.ts', 'newsletters.ts', 'sending-setup.ts', 'registrations-read.ts']) {
      const source = readFileSync(new URL(file, dir), 'utf-8');
      expect(source, file).not.toMatch(/nevApiComputePost|dataApiPost/);
    }
  });
});

describe('operation-mode guard (real, default READ_ONLY)', () => {
  it('denies every write and delete tool and allows the reads', () => {
    for (const name of WRITES) expect(isOperationAllowed(name), name).toBe(false);
    for (const name of READS.concat(RESTRICTED_READS)) expect(isOperationAllowed(name), name).toBe(true);
  });

  it('a denied send or write never reaches nev-api, even with confirmed=true', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupChannels(impl);
    for (const [name, args] of [
      ['nevent_send_push', { title: 't', message: 'm', confirmed: true }],
      ['nevent_resend_sms', { campaign_id: 'c1', target: 'FAILED', confirmed: true }],
      ['nevent_submit_whatsapp_template', { template_id: 't1', confirmed: true }],
      ['nevent_manage_whatsapp_template', { action: 'delete', template_id: 't1', confirmed: true }],
      ['nevent_review_registrations', { action: 'approve', purchase_ids: [HEX] }],
    ] as const) {
      expect(errorOf(await server.invoke(name, { ...args })).code, name).toBe('operation_not_permitted');
    }
    expect(calls).toHaveLength(0);
  });

  it('a read tool still works', async () => {
    const { impl } = routedFetch({ [`GET ${API}/sender-identities`]: [] });
    const { server } = setupChannels(impl);
    const out = JSON.parse((await server.invoke('nevent_sending_setup', {}) as { content: Array<{ text: string }> }).content[0]!.text) as { senders: unknown[] };
    expect(out.senders).toEqual([]);
  });
});

describe('audit log redaction', () => {
  it('stores WhatsApp example values as [REDACTED] but keeps the rest', () => {
    const out = redactSensitiveFields(
      { action: 'create', template_name: 'recordatorio', body_text: 'Hola {{name}}', variable_examples: { name: 'Ana García', email: 'ana@example.com' } },
      'nevent_manage_whatsapp_template'
    );
    expect(out['variable_examples']).toBe('[REDACTED]');
    expect(out['template_name']).toBe('recordatorio');
    expect(JSON.stringify(out)).not.toMatch(/Ana García|ana@example/);
  });

  it('masks e-mails and phones typed into the text of a push or a button', () => {
    const push = redactSensitiveFields({ title: 'Aviso', message: 'Escríbenos a ayuda@example.com o al +34 600 111 222' }, 'nevent_send_push');
    expect(JSON.stringify(push)).not.toMatch(/ayuda@example\.com|600 111 222/);
    expect(push['title']).toBe('Aviso');
    const button = redactSensitiveFields({ action: 'update', buttons: [{ type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+34 911 222 333' }] }, 'nevent_manage_whatsapp_template');
    expect(JSON.stringify(button)).not.toContain('911 222 333');
  });
});

describe('client: extra headers and the broadcast 429', () => {
  it('sends the extra headers but never lets them replace Authorization or Content-Type', async () => {
    const { impl, calls } = routedFetch({ [`POST ${API}/x`]: {} });
    vi.stubGlobal('fetch', impl);
    const c = new BaseClient({ baseUrl: API, jwtToken: 'real-jwt', timeoutMs: 1000 });
    await c.request('POST', '/x', { body: {}, headers: { 'Idempotency-Key': 'k1', Authorization: 'Bearer evil', 'Content-Type': 'text/plain' } });
    expect(calls[0]!.headers['Idempotency-Key']).toBe('k1');
    expect(calls[0]!.headers['Authorization']).toBe('Bearer real-jwt');
    expect(calls[0]!.headers['Content-Type']).toBe('application/json');
  });

  it('a 429 without retryAfterSeconds keeps the old message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ retryAfter: 30 }, 429)));
    const c = new BaseClient({ baseUrl: API, jwtToken: 'j', timeoutMs: 1000 });
    await expect(c.request('GET', '/x')).rejects.toMatchObject({ neventError: { type: 'rate_limit_error', message: expect.stringContaining('Retry after 30 seconds') } });
  });
});
