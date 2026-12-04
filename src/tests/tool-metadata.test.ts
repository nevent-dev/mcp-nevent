/**
 * Tool metadata required by the Anthropic and OpenAI connector directories:
 * explicit annotations on EVERY tool (including idempotentHint), a top-level
 * title (kept in annotations.title too, for older clients) and server icons.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { PaidMediaClient } from '../clients/paid-media-client.js';
import { SessionClients } from '../clients/session-clients.js';
import { TOOL_OPERATIONS } from '../config/operation-mode.js';
import { idempotentHintFor } from '../tools/tool-metadata.js';

let tools: Tool[];
let client: Client;

beforeAll(async () => {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const paid = new PaidMediaClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({
    dataClient,
    neventApiUrl: 'http://stub',
    mongoUri: 'mongodb://stub',
    enableToolCallLogging: false,
    paidMediaClient: paid,
    sessionClients: new SessionClients(dataClient, paid, 'http://stub'),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'metadata-test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  tools = (await client.listTools()).tools;
});

describe('tool metadata completeness', () => {
  it('lists all 125 tools', () => {
    expect(tools).toHaveLength(125);
  });

  it('every tool has a top-level title equal to annotations.title', () => {
    for (const t of tools) {
      expect(typeof t.title, `${t.name} title`).toBe('string');
      expect(t.title!.length, `${t.name} title`).toBeGreaterThan(2);
      expect(t.annotations?.title, `${t.name} annotations.title`).toBe(t.title);
    }
  });

  it('every tool has the four hints as explicit booleans', () => {
    for (const t of tools) {
      const a = t.annotations;
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        expect(typeof a?.[hint], `${t.name}.${hint}`).toBe('boolean');
      }
    }
  });

  it('hints are consistent with the operation classification', () => {
    for (const t of tools) {
      const op = TOOL_OPERATIONS[t.name];
      if (op === 'READ') {
        // nevent_switch_tenant is classified READ but is not readOnlyHint (it changes session state).
        if (t.name !== 'nevent_switch_tenant') {
          expect(t.annotations?.readOnlyHint, `${t.name} readOnlyHint`).toBe(true);
        }
        expect(t.annotations?.idempotentHint, `${t.name} idempotentHint`).toBe(true);
      } else {
        expect(t.annotations?.readOnlyHint, `${t.name} readOnlyHint`).toBe(false);
      }
      if (t.annotations?.readOnlyHint) {
        expect(t.annotations.destructiveHint, `${t.name} destructiveHint`).toBe(false);
      }
    }
  });

  it('writes: creates, sends and schedules are not idempotent; updates, renames and deletes are', () => {
    const hint = (name: string) => tools.find((t) => t.name === name)!.annotations!.idempotentHint;
    for (const name of [
      'nevent_create_campaign',
      'nevent_schedule_campaign',
      'nevent_create_segment',
      'nevent_create_template',
      'nevent_clone_template',
      'nevent_send_test_template',
      'nevent_create_short_url',
      'nevent_create_bulk_user_short_urls',
      'nevent_upload_image',
    ]) {
      expect(hint(name), name).toBe(false);
    }
    for (const name of [
      'nevent_update_segment',
      'nevent_update_template',
      'nevent_rename_template',
      'nevent_update_short_url',
      'nevent_delete_image',
      'nevent_reset_tenant',
    ]) {
      expect(hint(name), name).toBe(true);
    }
  });

  it('idempotentHintFor defaults to false for unclassified tools', () => {
    expect(idempotentHintFor('nevent_not_a_tool')).toBe(false);
  });

  it('names and input schemas are untouched (every tool still has an object schema)', () => {
    for (const t of tools) {
      expect(t.name).toMatch(/^nevent_[a-z_]+$/);
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(t.inputSchema.type).toBe('object');
    }
  });
});

describe('server identity', () => {
  it('advertises title, website and icons', () => {
    const info = client.getServerVersion()!;
    expect(info.name).toBe('nevent-mcp');
    expect(info.title).toBe('Nevent');
    expect(info.websiteUrl).toBe('https://nevent.ai');
    expect(info.icons?.length).toBeGreaterThan(0);
    for (const icon of info.icons!) {
      expect(icon.src).toMatch(/^https:\/\/nevent\.ai\//);
    }
  });
});
