/**
 * Coverage phase 2 policy: classification, annotations, confirmation in the schema, who can see
 * the tools (bearer-passthrough, read-only OAuth clients), what the audit log keeps and what the
 * operation-mode guard does with the real (READ_ONLY by default) setting.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { TOOL_OPERATIONS, isOperationAllowed, getToolOperationType, type OperationType } from '../config/operation-mode.js';
import {
  BEARER_WRITE_ALLOWLIST_HUMAN,
  isToolAllowedForSession,
  isToolAllowedInBearerPassthrough,
} from '../config/bearer-passthrough.js';
import { isToolAllowedForReadOnlyClient } from '../config/client-restrictions.js';
import { redactSensitiveFields } from '../tools/logging.js';
import { idempotentHintFor } from '../tools/tool-metadata.js';
import { NEVENT_MCP_INSTRUCTIONS } from '../server-instructions.js';
import { API, EVENT_ID, USER_ID, routedFetch, setupOps, parse, errorOf } from './helpers/coverage-harness.js';

/** name -> [operation type, destructiveHint, openWorldHint] */
const PHASE2: Readonly<Record<string, readonly [OperationType, boolean, boolean]>> = {
  nevent_campaign_action: ['DELETE', true, true],
  nevent_event_lifecycle: ['DELETE', true, true],
  nevent_invite_attendees: ['DELETE', true, true],
  nevent_ticket_support: ['DELETE', true, true],
  nevent_update_event_assistant_content: ['WRITE', true, true],
  nevent_manage_labels: ['WRITE', true, false],
  nevent_update_contact: ['WRITE', true, false],
  nevent_manage_segment: ['WRITE', false, false],
  nevent_create_coupons: ['WRITE', false, true],
  nevent_list_coupons: ['READ', false, false],
  nevent_export_coupons: ['READ', false, false],
  nevent_segment_analysis: ['READ', false, false],
  nevent_import_status: ['READ', false, false],
};
/** Tools no restricted session (support bot, read-only OAuth client) gets even though they are READ (decision 2026-12-03). */
const RESTRICTED_READS = ['nevent_export_coupons'];
const READS = Object.entries(PHASE2).filter(([k, v]) => v[0] === 'READ' && !RESTRICTED_READS.includes(k)).map(([k]) => k);
const WRITES = Object.entries(PHASE2).filter(([, v]) => v[0] !== 'READ').map(([k]) => k);

let client: Client;

beforeAll(async () => {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({ dataClient, neventApiUrl: 'http://stub', enableToolCallLogging: false });
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'ops-policy-test', version: '0.0.0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

describe('classification and annotations', () => {
  it('every phase 2 tool is classified as designed', () => {
    for (const [name, [op]] of Object.entries(PHASE2)) {
      expect(TOOL_OPERATIONS[name], name).toBe(op);
    }
  });

  it('are listed with honest annotations, a title and the admin vocabulary', async () => {
    const tools = (await client.listTools()).tools;
    for (const [name, [op, destructive, openWorld]] of Object.entries(PHASE2)) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t!.annotations, name).toMatchObject({
        readOnlyHint: op === 'READ',
        destructiveHint: destructive,
        openWorldHint: openWorld,
      });
      expect(typeof t!.annotations?.idempotentHint, name).toBe('boolean');
      expect(t!.title, name).toBeTruthy();
      expect(t!.description, name).toMatch(/Also known as/);
      // tools names are verbs and at most 64 characters (directory rules)
      expect(name.length).toBeLessThanOrEqual(64);
    }
  });

  it('no tool mixes reading and writing: reads are readOnly, every other one is not', async () => {
    const tools = (await client.listTools()).tools;
    for (const name of READS) expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint).toBe(true);
    for (const name of WRITES) expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint).toBe(false);
  });

  it('idempotentHint: only the tools that set values are idempotent writes', () => {
    expect(idempotentHintFor('nevent_update_contact')).toBe(true);
    expect(idempotentHintFor('nevent_update_event_assistant_content')).toBe(true);
    for (const name of ['nevent_invite_attendees', 'nevent_ticket_support', 'nevent_create_coupons', 'nevent_campaign_action', 'nevent_event_lifecycle']) {
      expect(idempotentHintFor(name), name).toBe(false);
    }
    for (const name of READS) expect(idempotentHintFor(name)).toBe(true);
  });

  it('the Phase 2 tools are in the server instructions and the confirmation rule is stated', () => {
    for (const name of Object.keys(PHASE2)) expect(NEVENT_MCP_INSTRUCTIONS).toContain(name);
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('confirmed=true');
  });
});

describe('confirmation in the schema', () => {
  it('nevent_invite_attendees and nevent_ticket_support reject a call without the literal true', async () => {
    const invite = { event_id: EVENT_ID, ticket_type_id: 't', invitees: [{ email: 'a@example.com' }], notify_invitees: false };
    expect((await client.callTool({ name: 'nevent_invite_attendees', arguments: invite })).isError).toBe(true);
    expect((await client.callTool({ name: 'nevent_invite_attendees', arguments: { ...invite, confirmed: false } })).isError).toBe(true);
    const ticket = { action: 'resend', ticket_id: 'tk1' };
    expect((await client.callTool({ name: 'nevent_ticket_support', arguments: ticket })).isError).toBe(true);
    expect((await client.callTool({ name: 'nevent_ticket_support', arguments: { ...ticket, confirmed: 'yes' } })).isError).toBe(true);
  });

  it('notify_invitees has no default: omitting it is rejected', async () => {
    const r = await client.callTool({
      name: 'nevent_invite_attendees',
      arguments: { event_id: EVENT_ID, ticket_type_id: 't', invitees: [{ email: 'a@example.com' }], confirmed: true },
    });
    expect(r.isError).toBe(true);
  });

  it('rejects malformed ids, unknown actions and out-of-range values before any backend call', async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['nevent_event_lifecycle', { event_id: 'not-hex', action: 'publish' }],
      ['nevent_event_lifecycle', { event_id: EVENT_ID, action: 'draft' }],
      ['nevent_event_lifecycle', { event_id: EVENT_ID, action: 'set_state', state: 'CANCELLED' }],
      ['nevent_campaign_action', { campaign_id: 'a/b', action: 'pause' }],
      ['nevent_campaign_action', { campaign_id: 'c1', action: 'enable' }],
      ['nevent_update_contact', { user_id: USER_ID, communication_preferences: { sms: true } }],
      ['nevent_update_contact', { user_id: USER_ID, communication_preferences: { email: true } }],
      ['nevent_update_contact', { user_id: USER_ID, communication_preferences: { push: true } }],
      ['nevent_update_contact', { user_id: USER_ID, communication_preferences: { whatsapp: true } }],
      ['nevent_update_contact', { user_id: USER_ID, personal_data: { email: 'x@example.com' } }],
      ['nevent_create_coupons', { event_id: EVENT_ID, quantity: 101, discount_type: 'percentage', discount_value: 5, uses_limit: 1 }],
      ['nevent_list_coupons', { event_id: EVENT_ID, sort_by: 'password' }],
      ['nevent_manage_labels', { action: 'delete' }],
      ['nevent_manage_labels', { action: 'assign', label_id: 'l', entity_type: 'wallets', entity_id: 'x' }],
    ];
    for (const [name, args] of bad) {
      expect((await client.callTool({ name, arguments: args })).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });

  it('the money-moving and tenant-admin endpoints are not offered', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => /wallet(?!_movements$)|cashless|balance|admin_invitation|invite_admin/.test(n))).toBe(false);
  });
});

describe('who can see the tools', () => {
  it('bearer-passthrough sees the 3 new READ tools and none of the writes', () => {
    for (const name of READS) expect(isToolAllowedInBearerPassthrough(name), name).toBe(true);
    for (const name of WRITES) expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
  });

  it('no phase 2 write tool is in BEARER_WRITE_ALLOWLIST_HUMAN, so not even a HUMAN session with writes=human gets it', () => {
    for (const name of WRITES) {
      expect(BEARER_WRITE_ALLOWLIST_HUMAN.has(name), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'human'), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'SERVICE' }, 'human'), name).toBe(false);
    }
    for (const name of READS) expect(isToolAllowedForSession(name, { principalType: 'SERVICE' }, 'off')).toBe(true);
  });

  it('the restricted READ tools are hidden from the support bot and read-only clients', () => {
    for (const name of RESTRICTED_READS) {
      expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
      expect(isToolAllowedForSession(name, { principalType: 'HUMAN' }, 'off'), name).toBe(false);
      expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
    }
  });

  it('read-only OAuth clients (fail-closed) get only the READ ones', () => {
    for (const name of READS) expect(isToolAllowedForReadOnlyClient(name), name).toBe(true);
    for (const name of WRITES) expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
  });

  it('a file that imports the write client registers only WRITE / DELETE tools, and the read files never import it', () => {
    const dir = new URL('../tools/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(new URL(file, dir), 'utf-8');
      const importsWriteApi = /from '\.\.\/clients\/write-api\.js'/.test(source);
      const tools = [...source.matchAll(/^\s+'(nevent_[a-z_]+)',$/gm)].map((m) => m[1]!);
      if (importsWriteApi) {
        expect(tools.length, file).toBeGreaterThan(0);
        for (const t of tools) expect(getToolOperationType(t), `${file}: ${t}`).not.toBe('READ');
      }
    }
    for (const file of ['audience-status.ts', 'coupons.ts', 'contacts.ts', 'sales.ts', 'audience.ts', 'event-detail.ts']) {
      expect(readFileSync(new URL(file, dir), 'utf-8'), file).not.toContain('write-api');
    }
  });
});

describe('operation-mode guard (real, default READ_ONLY)', () => {
  it('denies every write and delete tool and allows the reads', () => {
    for (const name of WRITES) expect(isOperationAllowed(name), name).toBe(false);
    for (const name of READS) expect(isOperationAllowed(name), name).toBe(true);
  });

  it('a denied write tool never reaches nev-api', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupOps(impl);
    for (const [name, args] of [
      ['nevent_campaign_action', { campaign_id: 'c1', action: 'pause' }],
      ['nevent_manage_labels', { action: 'create', value: 'VIP' }],
      ['nevent_ticket_support', { action: 'resend', ticket_id: 'tk1', confirmed: true }],
    ] as const) {
      expect(errorOf(await server.invoke(name, { ...args })).code).toBe('operation_not_permitted');
    }
    expect(calls).toHaveLength(0);
  });

  it('a read tool still works', async () => {
    const { impl } = routedFetch({ [`GET ${API}/users/load/history`]: { jobs: [], total: 0 } });
    const { server } = setupOps(impl);
    expect(parse(await server.invoke('nevent_import_status', {}))['total']).toBe(0);
  });
});

describe('audit log redaction', () => {
  it('stores contact data, invitee lists and coupon codes as [REDACTED] but keeps ids and flags', () => {
    const contact = redactSensitiveFields(
      {
        user_id: USER_ID,
        personal_data: { name: 'Ana', surname1: 'García', phone: '600111222', birth_date: '1990-05-17' },
        custom_fields: [{ property_definition_id: 'p1', value: 'Techno' }],
        communication_preferences: { email: false },
        confirmed: true,
      },
      'nevent_update_contact'
    );
    expect(contact['personal_data']).toBe('[REDACTED]');
    expect(contact['custom_fields']).toBe('[REDACTED]');
    expect(contact['user_id']).toBe(USER_ID);
    expect(contact['communication_preferences']).toEqual({ email: false });
    expect(JSON.stringify(contact)).not.toMatch(/Ana|García|600111222|1990|Techno/);

    const invite = redactSensitiveFields(
      { event_id: EVENT_ID, invitees: [{ email: 'ana@example.com' }], notify_invitees: true, confirmed: true },
      'nevent_invite_attendees'
    );
    expect(invite['invitees']).toBe('[REDACTED]');
    expect(invite['event_id']).toBe(EVENT_ID);

    expect(redactSensitiveFields({ action: 'assign', ticket_id: 'tk1', email: 'new@example.com' }, 'nevent_ticket_support')['email']).toBe('[REDACTED]');
    expect(redactSensitiveFields({ event_id: EVENT_ID, code: 'SECRET50', quantity: undefined }, 'nevent_create_coupons')['code']).toBe('[REDACTED]');
  });

  it('masks e-mails and phones typed into free text of tools without a per-tool rule', () => {
    const out = redactSensitiveFields(
      { event_id: EVENT_ID, access_rules: 'Call +34 600 111 222 or mail help@example.com', faqs: [{ question: 'Who?', answer: 'Ask help@example.com' }] },
      'nevent_update_event_assistant_content'
    );
    expect(JSON.stringify(out)).not.toMatch(/help@example\.com|600 111 222/);
  });
});
