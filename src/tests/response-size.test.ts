/**
 * Response size cap in `ok()` and the optional `response_format` of the most
 * voluminous read tools (nevent_get_template, nevent_get_campaign).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const docs = vi.hoisted(() => {
  process.env['NEVENT_OPERATION_MODE'] = 'FULL';
  return {
    template: {
      _id: '0123456789abcdef01234567',
      name: 'Big template',
      format: 'MJML',
      tags: ['promo'],
      htmlBody: '<html>' + 'x'.repeat(40_000) + '</html>',
      mjmlBody: '<mjml>' + 'y'.repeat(40_000) + '</mjml>',
      processedImages: ['a.png'],
    } as Record<string, unknown>,
    campaign: {
      _id: '0123456789abcdef01234567',
      name: 'Big campaign',
      status: 'EXECUTED',
      emailSubject: 'Hi',
      emailBody: '<p>' + 'z'.repeat(100_000) + '</p>',
      tracked_links: [{ url: 'https://a' }, { url: 'https://b' }],
    } as Record<string, unknown>,
  };
});

vi.mock('mongodb', () => {
  class ObjectId {
    constructor(private readonly v: string) {}
    toString(): string { return this.v; }
  }
  class MongoClient {
    async connect(): Promise<void> {}
    db() {
      return {
        collection: (name: string) => ({
          findOne: async () => {
            if (name === 'email_templates') return docs.template;
            if (name === 'campaign') return docs.campaign;
            return null;
          },
        }),
      };
    }
  }
  return { MongoClient, ObjectId };
});

import {
  ok,
  getMaxResponseChars,
  DEFAULT_MAX_RESPONSE_CHARS,
  DOCUMENT_MAX_RESPONSE_CHARS,
} from '../tools/helpers.js';
import { registerTemplateTools } from '../tools/templates.js';
import { registerCampaignTools } from '../tools/campaigns.js';
import { DataClient } from '../clients/data-client.js';

afterEach(() => vi.unstubAllEnvs());

const textOf = (r: { content: Array<{ text: string }> }): string => r.content[0]!.text;

describe('ok() size cap', () => {
  it('leaves small responses untouched (valid JSON, identical to before)', () => {
    const r = ok({ a: 1, list: [1, 2, 3] });
    expect(textOf(r)).toBe('{"a":1,"list":[1,2,3]}');
  });

  it('defaults to 80,000 characters', () => {
    expect(getMaxResponseChars()).toBe(80_000);
    expect(DEFAULT_MAX_RESPONSE_CHARS).toBe(80_000);
    const text = textOf(ok({ blob: 'a'.repeat(100_000) }));
    expect(text.startsWith('{"blob":"aaaa')).toBe(true);
    expect(text).toContain('[TRUNCATED: showing the first 80000 of 100011 characters (limit 80000).');
    expect(text).toContain('narrower filters');
    expect(text.length).toBeLessThan(80_500);
  });

  it('does not truncate at exactly the cap', () => {
    const payload = { s: 'a'.repeat(80_000 - '{"s":""}'.length) };
    expect(JSON.stringify(payload).length).toBe(80_000);
    expect(textOf(ok(payload))).not.toContain('TRUNCATED');
  });

  it('MCP_MAX_RESPONSE_CHARS overrides the cap; 0 disables it; garbage falls back to the default', () => {
    vi.stubEnv('MCP_MAX_RESPONSE_CHARS', '1000');
    expect(textOf(ok({ s: 'a'.repeat(2000) }))).toContain('(limit 1000)');
    vi.stubEnv('MCP_MAX_RESPONSE_CHARS', '0');
    expect(textOf(ok({ s: 'a'.repeat(100_000) }))).not.toContain('TRUNCATED');
    vi.stubEnv('MCP_MAX_RESPONSE_CHARS', 'lots');
    expect(getMaxResponseChars()).toBe(80_000);
    vi.stubEnv('MCP_MAX_RESPONSE_CHARS', '-5');
    expect(getMaxResponseChars()).toBe(80_000);
  });

  it('a tool-specific hint replaces the generic advice', () => {
    const text = textOf(ok({ s: 'a'.repeat(100_000) }, { hint: 'Call X with id.' }));
    expect(text).toContain('Call X with id.]');
    expect(text).not.toContain('narrower filters');
  });

  it('documentCap raises the cap for single-document tools but never lowers it', () => {
    const big = { s: 'a'.repeat(100_000) };
    expect(textOf(ok(big, { documentCap: DOCUMENT_MAX_RESPONSE_CHARS }))).not.toContain('TRUNCATED');
    vi.stubEnv('MCP_MAX_RESPONSE_CHARS', '500000');
    expect(textOf(ok(big, { documentCap: 1000 }))).not.toContain('TRUNCATED');
  });

  it('never cuts a surrogate pair in half', () => {
    vi.stubEnv('MCP_MAX_RESPONSE_CHARS', '12');
    const text = textOf(ok('😀😀😀😀😀😀😀😀'));
    const body = text.slice(0, text.indexOf('\n\n[TRUNCATED'));
    expect(body).not.toMatch(/[\ud800-\udbff]$/);
  });
});

// ---------------------------------------------------------------------------
type Handler = (params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function capture(register: (server: McpServer) => void): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const fake = {
    tool: (...args: unknown[]) => {
      handlers.set(args[0] as string, args[args.length - 1] as Handler);
    },
  } as unknown as McpServer;
  register(fake);
  return handlers;
}

function dataClient(): DataClient {
  const c = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' }, 'tenant-1');
  return c;
}

describe('nevent_get_template response_format', () => {
  const handlers = () =>
    capture((s) => registerTemplateTools(s, 'mongodb://stub', dataClient(), 'http://stub'));
  const call = async (args: Record<string, unknown>) => {
    const r = await handlers().get('nevent_get_template')!({ template_id: '0123456789abcdef01234567', ...args });
    return { raw: textOf(r), json: JSON.parse(textOf(r).split('\n\n[TRUNCATED')[0]!) as { template: Record<string, unknown> } };
  };

  it('default is detailed: full HTML and MJML, exactly as before (no truncation below the document cap)', async () => {
    const { raw, json } = await call({});
    expect(raw).not.toContain('TRUNCATED');
    expect(json.template['htmlBody']).toBe(docs.template['htmlBody']);
    expect(json.template['mjmlBody']).toBe(docs.template['mjmlBody']);
    expect(json.template['processedImages']).toEqual(['a.png']);
  });

  it('concise omits the bodies, reports their sizes and says how to get them', async () => {
    const { raw, json } = await call({ response_format: 'concise' });
    expect(raw.length).toBeLessThan(2_000);
    expect(json.template).not.toHaveProperty('htmlBody');
    expect(json.template).not.toHaveProperty('mjmlBody');
    expect(json.template['htmlBodyChars']).toBe((docs.template['htmlBody'] as string).length);
    expect(json.template['note']).toContain('response_format="detailed"');
    expect(json.template['name']).toBe('Big template');
  });
});

describe('nevent_get_campaign response_format', () => {
  const call = async (args: Record<string, unknown>) => {
    const handlers = capture((s) => registerCampaignTools(s, 'mongodb://stub', dataClient()));
    const r = await handlers.get('nevent_get_campaign')!({ campaign_id: '0123456789abcdef01234567', ...args });
    return JSON.parse(textOf(r).split('\n\n[TRUNCATED')[0]!) as Record<string, unknown>;
  };

  it('default is detailed and keeps emailBody and tracked_links', async () => {
    const c = await call({});
    expect(c['emailBody']).toBe(docs.campaign['emailBody']);
    expect(c['tracked_links']).toHaveLength(2);
  });

  it('concise drops the body and link list but keeps metrics and identity', async () => {
    const c = await call({ response_format: 'concise' });
    expect(c).not.toHaveProperty('emailBody');
    expect(c).not.toHaveProperty('tracked_links');
    expect(c['emailBodyChars']).toBe((docs.campaign['emailBody'] as string).length);
    expect(c['tracked_links_count']).toBe(2);
    expect(c['metrics']).toBeDefined();
    expect(c['name']).toBe('Big campaign');
  });
});
