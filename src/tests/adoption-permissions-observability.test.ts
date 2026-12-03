/**
 * Adoption tests: friendly permission errors, per-invocation observability and
 * product vocabulary in tool descriptions / help.
 *
 * - 403 / 401 map to plain-language guidance (no "activate a mode" advice).
 * - The operation-mode denial says it is a server-wide setting.
 * - One `Tool call` line is logged per invocation and `Upstream API error`
 *   carries tool / userId / tenantId / method (ids only).
 * - Descriptions no longer talk about "STANDARD or FULL operation mode" and
 *   mention Magic Links.
 *
 * @module tests/adoption-permissions-observability
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logs = vi.hoisted(() => ({
  info: [] as Array<[Record<string, unknown>, string]>,
  error: [] as Array<[Record<string, unknown>, string]>,
}));

vi.mock('../logger.js', () => {
  const noop = vi.fn();
  return {
    logger: {
      info: (o: Record<string, unknown>, m: string) => logs.info.push([o, m]),
      error: (o: Record<string, unknown>, m: string) => logs.error.push([o, m]),
      warn: noop,
      debug: noop,
    },
  };
});

import { BaseClient, NeventApiError } from '../clients/base-client.js';
import { err, toErrorEnvelope } from '../tools/helpers.js';
import { applyCallObservability } from '../tools/call-observability.js';
import { getToolCallLogFields } from '../call-context.js';
import { getOperationDeniedMessage } from '../config/operation-mode.js';
import { registerShortUrlTools } from '../tools/short-urls.js';
import { registerHelpTool } from '../tools/help.js';
import { registerSegmentTools } from '../tools/segments.js';
import { NEVENT_MCP_INSTRUCTIONS } from '../server-instructions.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import type { ShortUrlClient } from '../clients/short-url-client.js';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  logs.info.length = 0;
  logs.error.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

// ---------------------------------------------------------------------------
// 403 / 401 messages
// ---------------------------------------------------------------------------

describe('permission error guidance', () => {
  const client = new BaseClient({ baseUrl: 'https://api.test', jwtToken: 't' });

  async function failWith(status: number, body: unknown): Promise<NeventApiError> {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(status, body)));
    try {
      await client.post('/admin/short-url', { a: 1 });
    } catch (e) {
      return e as NeventApiError;
    }
    throw new Error('expected a rejection');
  }

  it('403 tells the model the user lacks the Admin/Owner role and what to do', async () => {
    const e = await failWith(403, { message: 'Forbidden' });
    expect(e.neventError.code).toBe('forbidden');
    const m = e.neventError.message;
    expect(m).toContain('Forbidden');
    expect(m).toMatch(/Admin or Owner role/);
    expect(m).toMatch(/Owner of their organization/);
    expect(m).toMatch(/right Nevent account/);
    expect(m).not.toMatch(/STANDARD|FULL/);
    expect(m).toMatch(/do not suggest activating any mode/i);
  });

  it('401 tells the model to reconnect the connector', async () => {
    const e = await failWith(401, {});
    expect(e.neventError.code).toBe('invalid_token');
    expect(e.neventError.message).toMatch(/expired/);
    expect(e.neventError.message).toMatch(/reconnect the Nevent connector/);
    expect(e.neventError.message).toMatch(/Operator hint, self-hosted\/stdio: check that NEVENT_JWT_TOKEN/);
  });

  it('keeps the upstream machine code while adding guidance', async () => {
    const e = await failWith(403, { error: { code: 'ACCESS_DENIED', message: 'nope' } });
    expect(e.neventError.code).toBe('ACCESS_DENIED');
    expect(e.neventError.message).toMatch(/Admin or Owner role/);
  });

  it('err() adds the guidance to tool-built forbidden envelopes, once', () => {
    const envelope = {
      error: { type: 'authentication_error' as const, message: 'Access denied. Listing segments requires at least ADMIN role.', code: 'forbidden' },
    };
    const once = err(envelope).content[0].text;
    expect(once).toContain('Listing segments requires at least ADMIN role.');
    expect(once).toMatch(/Admin or Owner role/);

    const twice = err(JSON.parse(once) as typeof envelope).content[0].text;
    expect(twice.match(/\[Nevent permissions\]/g)).toHaveLength(1);

    const viaTypedClient = err(toErrorEnvelope(new NeventApiError({ type: 'authentication_error', message: 'x', code: 'forbidden' })));
    expect(viaTypedClient.content[0].text.match(/\[Nevent permissions\]/g)).toHaveLength(1);
  });

  it('err() maps raw 401 codes and leaves other errors untouched', () => {
    const unauth = err({ error: { type: 'authentication_error', message: 'Session', code: 'unauthorized' } });
    expect(unauth.content[0].text).toMatch(/reconnect the Nevent connector/);
    const other = err({ error: { type: 'not_found', message: 'Gone', code: 'not_found' } });
    expect(other.content[0].text).not.toMatch(/Nevent permissions/);
  });

  it('operation-mode denial says it is server-wide and not about the user account', () => {
    const msg = getOperationDeniedMessage('nevent_create_short_url');
    expect(msg).toMatch(/administrator of this MCP server/);
    expect(msg).toMatch(/not related to the user's account/);
    expect(msg).not.toMatch(/activate/i);
  });
});

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

type Handler = (params: Record<string, unknown>) => Promise<unknown>;

function observedServer(userId: string | null = 'user-1') {
  const tools: Record<string, Handler> = {};
  const server = {
    tool(name: string, ...rest: unknown[]) {
      tools[name] = rest[rest.length - 1] as Handler;
    },
  };
  applyCallObservability(server as unknown as McpServer, {
    userId,
    getTenantId: () => 'tenant-active',
    getHomeTenantId: () => 'tenant-home',
  });
  return { server, tools };
}

describe('per-invocation observability', () => {
  it('logs one structured line per ok call with ids and duration only', async () => {
    const { server, tools } = observedServer();
    server.tool('nevent_x', 'desc', {}, async () => ({ content: [{ type: 'text', text: '{"a":1}' }] }));
    await tools['nevent_x']({ secret: 'do-not-log' });

    expect(logs.info).toHaveLength(1);
    const [fields, message] = logs.info[0];
    expect(message).toBe('Tool call');
    expect(fields).toMatchObject({ tool: 'nevent_x', userId: 'user-1', tenantId: 'tenant-active', homeTenantId: 'tenant-home', outcome: 'ok' });
    expect(typeof fields['durationMs']).toBe('number');
    expect(JSON.stringify(fields)).not.toContain('do-not-log');
  });

  it('logs outcome=error with the error code', async () => {
    const { server, tools } = observedServer();
    server.tool('nevent_y', 'desc', {}, async () => err({ error: { type: 'authentication_error', message: 'm', code: 'forbidden' } }));
    await tools['nevent_y']({});
    expect(logs.info[0][0]).toMatchObject({ tool: 'nevent_y', outcome: 'error', errorCode: 'forbidden' });
  });

  it('logs and rethrows when the handler throws', async () => {
    const { server, tools } = observedServer();
    server.tool('nevent_z', 'desc', {}, async () => {
      throw new Error('boom');
    });
    await expect(tools['nevent_z']({})).rejects.toThrow('boom');
    expect(logs.info[0][0]).toMatchObject({ outcome: 'error', errorCode: 'handler_exception' });
  });

  it('tags Upstream API error with tool, userId, tenantId and method', async () => {
    const { server, tools } = observedServer();
    const client = new BaseClient({ baseUrl: 'https://api.test', jwtToken: 't' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(403, { message: 'Forbidden' })));
    server.tool('nevent_create_short_url', 'desc', {}, async () => {
      try {
        await client.post('/admin/short-url', { longUrl: 'https://x' });
        return { content: [] };
      } catch (e) {
        return err(toErrorEnvelope(e));
      }
    });
    await tools['nevent_create_short_url']({});

    expect(logs.error).toHaveLength(1);
    const [fields, message] = logs.error[0];
    expect(message).toBe('Upstream API error');
    expect(fields).toMatchObject({
      tool: 'nevent_create_short_url',
      userId: 'user-1',
      tenantId: 'tenant-active',
      homeTenantId: 'tenant-home',
      method: 'POST',
      status: 403,
      path: '/admin/short-url',
    });
    expect(logs.info[0][0]).toMatchObject({ outcome: 'error', errorCode: 'forbidden' });
  });

  it('keeps each concurrent call isolated to its own user and tenant', async () => {
    const tools: Record<string, Handler> = {};
    const makeServer = (userId: string, tenantId: string) => {
      const server = {
        tool(name: string, ...rest: unknown[]) {
          tools[name] = rest[rest.length - 1] as Handler;
        },
      };
      applyCallObservability(server as unknown as McpServer, {
        userId,
        getTenantId: () => tenantId,
        getHomeTenantId: () => tenantId,
      });
      return server;
    };
    const slow = async () => {
      // Yield so both calls interleave inside their own async contexts.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { content: [{ type: 'text', text: JSON.stringify(getToolCallLogFields()) }] };
    };
    makeServer('user-A', 'tenant-A').tool('tool_a', 'd', {}, slow);
    makeServer('user-B', 'tenant-B').tool('tool_b', 'd', {}, slow);

    const [a, b] = (await Promise.all([tools['tool_a']({}), tools['tool_b']({})])) as Array<{
      content: Array<{ text: string }>;
    }>;

    expect(JSON.parse(a.content[0].text)).toMatchObject({ tool: 'tool_a', userId: 'user-A', tenantId: 'tenant-A' });
    expect(JSON.parse(b.content[0].text)).toMatchObject({ tool: 'tool_b', userId: 'user-B', tenantId: 'tenant-B' });
    const logged = logs.info.map(([f]) => f);
    expect(logged).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: 'tool_a', userId: 'user-A', tenantId: 'tenant-A' }),
        expect.objectContaining({ tool: 'tool_b', userId: 'user-B', tenantId: 'tenant-B' }),
      ])
    );
  });

  it('context is empty outside a tool call', () => {
    expect(getToolCallLogFields()).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Vocabulary / wording
// ---------------------------------------------------------------------------

function collectDescriptions(register: (s: McpServer) => void): Record<string, string> {
  const out: Record<string, string> = {};
  const server = {
    tool(name: string, description: string) {
      out[name] = description;
    },
  };
  register(server as unknown as McpServer);
  return out;
}

describe('tool descriptions and help wording', () => {
  const shortUrls = collectDescriptions((s) => registerShortUrlTools(s, {} as ShortUrlClient));

  it('short URL tools are findable as Magic Links', () => {
    for (const name of ['nevent_create_short_url', 'nevent_update_short_url', 'nevent_list_short_urls']) {
      expect(shortUrls[name]).toMatch(/Magic Link/);
    }
    expect(shortUrls['nevent_create_short_url']).toMatch(/enlace mágico/);
    expect(shortUrls['nevent_create_bulk_user_short_urls']).toMatch(/enlaces mágicos personalizados/);
  });

  it('no description tells the model that an operation mode must be activated', () => {
    const segs = collectDescriptions((s) => registerSegmentTools(s, {} as DataClient, 'https://api.test'));
    for (const d of [...Object.values(shortUrls), ...Object.values(segs)]) {
      expect(d).not.toMatch(/requires (STANDARD|FULL)|operation mode/i);
    }
    expect(segs['nevent_list_segments']).toMatch(/segmentos/);
  });

  it('nevent_help index carries the glossary and never mentions operation modes', async () => {
    let handler: Handler | undefined;
    registerHelpTool({ tool: (_n: string, ..._r: unknown[]) => { handler = _r[_r.length - 1] as Handler; } } as unknown as McpServer);
    for (const topic of [undefined, 'short_urls', 'segments', 'templates', 'media', 'errors', 'campaigns']) {
      const res = (await handler!({ topic })) as { content: Array<{ text: string }> };
      const text = (JSON.parse(res.content[0].text) as { guidance: string }).guidance;
      expect(text).not.toMatch(/STANDARD|FULL (operation )?mode|FULL mode/);
      if (topic === undefined) {
        expect(text).toMatch(/Magic links/);
        expect(text).toMatch(/Plantillas/);
        expect(text).toMatch(/Segmentos/);
      }
    }
  });

  it('server instructions map admin-panel names and explain 403', () => {
    expect(NEVENT_MCP_INSTRUCTIONS).toMatch(/Magic links/);
    expect(NEVENT_MCP_INSTRUCTIONS).toMatch(/never tell the user to "activate a mode"/);
    expect(NEVENT_MCP_INSTRUCTIONS).toMatch(/Admin\/Owner role/);
  });
});
