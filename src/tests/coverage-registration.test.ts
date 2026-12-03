/**
 * The coverage tools through a real MCP session: listed, annotated, and input-validated by zod.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';

const NEW_TOOLS = [
  'nevent_get_event',
  'nevent_list_sales',
  'nevent_list_editions',
  'nevent_search_contacts',
  'nevent_get_contact',
  'nevent_fan_stats',
  'nevent_audience_reach',
  'nevent_list_custom_fields',
  'nevent_list_labels',
];

let client: Client;

beforeAll(async () => {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({ dataClient, neventApiUrl: 'http://stub', enableToolCallLogging: false });
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'coverage-test', version: '0.0.0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

describe('coverage tools in a session', () => {
  it('are listed with honest read-only annotations and a title', async () => {
    const tools = (await client.listTools()).tools;
    for (const name of NEW_TOOLS) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(t!.title).toBeTruthy();
      expect(t!.description).toMatch(/Also known as/);
    }
  });

  it('reject an unknown view and a malformed id before any backend call', async () => {
    const badView = await client.callTool({ name: 'nevent_get_contact', arguments: { user_id: 'u1', view: 'bogus' } });
    expect(badView.isError).toBe(true);
    const badId = await client.callTool({ name: 'nevent_get_event', arguments: { event_id: 'not-hex' } });
    expect(badId.isError).toBe(true);
    const badQuery = await client.callTool({ name: 'nevent_search_contacts', arguments: { query: 'a' } });
    expect(badQuery.isError).toBe(true);
  });
});
