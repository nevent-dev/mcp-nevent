/**
 * Product decisions of 2026-12-03 on PR "coverage phase 2":
 *
 *  1. Consent is disable-only: `nevent_update_contact` never grants or re-enables e-mail / push / SMS / WhatsApp consent.
 *  2. The coupon export (XLSX in S3 + signed URL) is not available to the support bot (bearer-passthrough) nor to
 *     read-only OAuth clients; the normal listing is.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { PaidMediaClient } from '../clients/paid-media-client.js';
import { SessionClients } from '../clients/session-clients.js';
import { UpdateContactSchema } from '../schemas/audience-ops.js';
import { isToolAllowedInBearerPassthrough, createBearerToolFilter } from '../config/bearer-passthrough.js';
import { isToolAllowedForReadOnlyClient, EXCLUDED_TOOLS_READONLY_CLIENT } from '../config/client-restrictions.js';
import { TOOL_OPERATIONS } from '../config/operation-mode.js';
import { COUPON_EXPORT_UNAVAILABLE_MESSAGE } from '../tools/coupons.js';
import { API, EVENT_ID, USER_ID, routedFetch } from './helpers/coverage-harness.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connect(toolFilter?: (name: string) => boolean): Promise<Client> {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const paid = new PaidMediaClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({
    dataClient,
    neventApiUrl: API,
    enableToolCallLogging: false,
    paidMediaClient: paid,
    sessionClients: new SessionClients(dataClient, paid, API),
    toolFilter,
  });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'decisions-test', version: '0.0.0' });
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

describe('consent is disable-only (nevent_update_contact)', () => {
  const schema = z.object(UpdateContactSchema);

  it.each(['email', 'push', 'sms', 'whatsapp'] as const)('the schema rejects %s: true and accepts %s: false', (channel) => {
    const base = { user_id: USER_ID };
    expect(schema.safeParse({ ...base, communication_preferences: { [channel]: true } }).success).toBe(false);
    expect(schema.safeParse({ ...base, communication_preferences: { [channel]: false } }).success).toBe(true);
  });

  it.each(['email', 'push'] as const)('%s: true is refused through a real server and nothing is sent to nev-api', async (channel) => {
    const { impl, calls } = routedFetch({});
    vi.stubGlobal('fetch', impl);
    const client = await connect();
    for (const confirmed of [undefined, true]) {
      const result = await client.callTool({
        name: 'nevent_update_contact',
        arguments: { user_id: USER_ID, communication_preferences: { [channel]: true }, ...(confirmed ? { confirmed } : {}) },
      });
      expect(result.isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
    await client.close();
  });

  it('descriptions say consent can only be disabled and never mention enabling it', async () => {
    const client = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'nevent_update_contact')!;
    expect(tool.description).toContain('can only be DISABLED');
    expect(tool.description).toContain('Also known as');
    expect(tool.description).not.toMatch(/can be enabled or disabled/);
    await client.close();
  });
});

describe('coupon export is not available to the support bot or to read-only clients', () => {
  const EXPORT = 'nevent_export_coupons';
  const LIST = 'nevent_list_coupons';

  it('is a READ tool, denied by the bearer-passthrough policy for HUMAN and SERVICE sessions, and by the read-only client policy', () => {
    expect(TOOL_OPERATIONS[EXPORT]).toBe('READ');
    expect(isToolAllowedInBearerPassthrough(EXPORT)).toBe(false);
    for (const principal of ['HUMAN', 'SERVICE'] as const) {
      for (const writes of ['off', 'human'] as const) {
        expect(createBearerToolFilter(principal, writes)(EXPORT), `${principal}/${writes}`).toBe(false);
      }
    }
    expect(EXCLUDED_TOOLS_READONLY_CLIENT.has(EXPORT)).toBe(true);
    expect(isToolAllowedForReadOnlyClient(EXPORT)).toBe(false);
  });

  it('the normal listing stays allowed for the support bot and read-only clients', () => {
    expect(isToolAllowedInBearerPassthrough(LIST)).toBe(true);
    expect(createBearerToolFilter('HUMAN', 'off')(LIST)).toBe(true);
    expect(createBearerToolFilter('SERVICE', 'off')(LIST)).toBe(true);
    expect(isToolAllowedForReadOnlyClient(LIST)).toBe(true);
  });

  it('helpbot session (bearer filter): export is not listed, the listing is, and calling export reaches nothing', async () => {
    const { impl, calls } = routedFetch({});
    vi.stubGlobal('fetch', impl);
    const client = await connect(createBearerToolFilter('HUMAN', 'off'));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain(LIST);
    expect(names).not.toContain(EXPORT);
    const result = await client.callTool({ name: EXPORT, arguments: { event_id: EVENT_ID } }).catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    await client.close();
  });

  it('read-only OAuth client session: export is not listed, the listing is', async () => {
    const client = await connect(isToolAllowedForReadOnlyClient);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain(LIST);
    expect(names).not.toContain(EXPORT);
    await client.close();
  });

  it('normal (unfiltered) session: both tools are listed and the export returns the link', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/events/${EVENT_ID}/coupons/export`]: { url: 'https://s3.example/c.xlsx?sig=1' } });
    vi.stubGlobal('fetch', impl);
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([LIST, EXPORT]));
    const result = await client.callTool({ name: EXPORT, arguments: { event_id: EVENT_ID } });
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe(`/events/${EVENT_ID}/coupons/export`);
    await client.close();
  });

  it('the listing tells a restricted client what to answer when the export is missing', async () => {
    const client = await connect(createBearerToolFilter('HUMAN', 'off'));
    const list = (await client.listTools()).tools.find((t) => t.name === LIST)!;
    expect(list.description).toContain(COUPON_EXPORT_UNAVAILABLE_MESSAGE);
    expect(COUPON_EXPORT_UNAVAILABLE_MESSAGE).toBe(
      'La exportación de cupones solo está disponible para administradores desde el panel o con Claude/ChatGPT conectados con su cuenta.'
    );
    await client.close();
  });
});

