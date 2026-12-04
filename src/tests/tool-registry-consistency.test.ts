/**
 * Pins the advertised tool count to what a real session registers, and the
 * server identity to the package version. A new tool added without updating the
 * classification table (or a registration that never reaches the probe) fails here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer, getToolCount } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { PaidMediaClient } from '../clients/paid-media-client.js';
import { SessionClients } from '../clients/session-clients.js';
import { TOOL_OPERATIONS } from '../config/operation-mode.js';
import { PKG_VERSION } from '../version.js';
import { NEVENT_MCP_INSTRUCTIONS } from '../server-instructions.js';

const FULL = { hasNeventApiUrl: true, hasMongoUri: true, hasPaidMediaClient: true, hasShortUrlClient: true };

async function connectFullSession(): Promise<Client> {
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
  const client = new Client({ name: 'registry-test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe('tool registry consistency', () => {
  it('getToolCount(full) equals the number of tools a real HTTP session lists', async () => {
    const client = await connectFullSession();
    const { tools } = await client.listTools();
    expect(getToolCount(FULL)).toBe(tools.length);
    expect(tools.length).toBe(125);
    await client.close();
  });

  it('every listed tool is classified in TOOL_OPERATIONS and vice versa', async () => {
    const client = await connectFullSession();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(Object.keys(TOOL_OPERATIONS).sort());
    await client.close();
  });

  it('serverInfo.version is the package.json version (not a hardcoded literal)', async () => {
    const client = await connectFullSession();
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string };
    expect(PKG_VERSION).toBe(pkg.version);
    expect(client.getServerVersion()).toMatchObject({ name: 'nevent-mcp', version: pkg.version });
    await client.close();
  });
});

describe('server instructions mention every tool', () => {
  it('lists each registered tool by name and states the real counts', async () => {
    const client = await connectFullSession();
    const names = (await client.listTools()).tools.map((t) => t.name);
    const missing = names.filter((n) => !NEVENT_MCP_INSTRUCTIONS.includes(n));
    expect(missing).toEqual([]);
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('Short URLs (10 tools)');
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('nevent_quote_campaign');
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('nevent_get_campaign_metrics');
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('Media library (3 tools)');
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('Contacts (3 tools)');
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('Audience (3 tools)');
    expect(NEVENT_MCP_INSTRUCTIONS).toContain('Events (3 tools)');
    await client.close();
  });
});
