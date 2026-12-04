/**
 * Coverage phase 4 policy: classification, annotations, who can see the tools (bearer-passthrough, read-only
 * OAuth clients), the read/write separation of the clients, the export decisions and the documentation.
 */

import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createNeventServer } from '../server.js';
import { DataClient } from '../clients/data-client.js';
import { TOOL_OPERATIONS, getToolOperationType, type OperationType } from '../config/operation-mode.js';
import {
  BEARER_WRITE_ALLOWLIST_HUMAN,
  EXCLUDED_TOOLS_BEARER_PASSTHROUGH,
  isToolAllowedForSession,
  isToolAllowedInBearerPassthrough,
} from '../config/bearer-passthrough.js';
import { EXCLUDED_TOOLS_READONLY_CLIENT, isToolAllowedForReadOnlyClient } from '../config/client-restrictions.js';
import { idempotentHintFor } from '../tools/tool-metadata.js';
import { NEVENT_MCP_INSTRUCTIONS } from '../server-instructions.js';
import { COMPUTE_POST_ALLOWED_PATHS } from '../clients/read-api.js';
import { routedFetch, setupAi } from './helpers/coverage-harness.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true, realIsOperationAllowed: actual.isOperationAllowed };
});

/** name -> [operation type, destructiveHint, openWorldHint] */
const PHASE4: Readonly<Record<string, readonly [OperationType, boolean, boolean]>> = {
  nevent_churn_risk: ['READ', false, false],
  nevent_best_send_time: ['READ', false, false],
  nevent_campaign_benchmark: ['READ', false, false],
  nevent_anomalies: ['READ', false, false],
  nevent_template_history: ['READ', false, false],
  nevent_monthly_report: ['READ', false, false],
  nevent_app_activity: ['READ', false, false],
  nevent_export: ['WRITE', false, false],
};
const READS = Object.entries(PHASE4).filter(([, v]) => v[0] === 'READ').map(([k]) => k);
const WRITES = Object.entries(PHASE4).filter(([, v]) => v[0] !== 'READ').map(([k]) => k);
/** READ for Admin / Owner sessions, but it may start a BigQuery + LLM generation: not for restricted sessions. */
const COSTLY_READS = ['nevent_monthly_report'];
const RESTRICTED_READS = READS.filter((name) => !COSTLY_READS.includes(name));
/** Routes the audit rejected: they must never be called by any phase 4 file. */
const REJECTED_ROUTES = ['/analyze', '/roi/forecast', '/ab-variants/generate', '/channel-mix', '/monthly/pdf', '/analytics/export', '/resolve'];

let client: Client;

beforeAll(async () => {
  const dataClient = new DataClient({ baseUrl: 'http://stub', jwtToken: 'stub' });
  const server = createNeventServer({ dataClient, neventApiUrl: 'http://stub', enableToolCallLogging: false });
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'ai-policy-test', version: '0.0.0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

describe('classification and annotations', () => {
  it('every phase 4 tool is classified as designed', () => {
    for (const [name, [op]] of Object.entries(PHASE4)) expect(TOOL_OPERATIONS[name], name).toBe(op);
  });

  it('is listed with honest annotations, a title and the admin vocabulary', async () => {
    const tools = (await client.listTools()).tools;
    for (const [name, [op, destructive, openWorld]] of Object.entries(PHASE4)) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t!.annotations, name).toMatchObject({ readOnlyHint: op === 'READ', destructiveHint: destructive, openWorldHint: openWorld });
      expect(typeof t!.annotations?.idempotentHint, name).toBe('boolean');
      expect(t!.title, name).toBeTruthy();
      expect(t!.description, name).toMatch(/Also known as/);
      expect(t!.description!.length, name).toBeLessThan(2600);
      expect(name.length).toBeLessThanOrEqual(64);
    }
  });

  it('no tool mixes reading and writing; the export is not idempotent (each call stores a file)', async () => {
    const tools = (await client.listTools()).tools;
    for (const name of READS) {
      expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint, name).toBe(true);
      expect(idempotentHintFor(name), name).toBe(true);
    }
    for (const name of WRITES) {
      expect(tools.find((t) => t.name === name)!.annotations?.readOnlyHint, name).toBe(false);
      expect(idempotentHintFor(name), name).toBe(false);
    }
  });

  it('descriptions that offer charts name the series; nothing describes a dropped endpoint as available', async () => {
    const tools = (await client.listTools()).tools;
    const text = (n: string) => tools.find((t) => t.name === n)!.description!;
    expect(text('nevent_best_send_time')).toMatch(/series to chart/);
    expect(text('nevent_anomalies')).toMatch(/series to chart/);
    expect(text('nevent_app_activity')).toMatch(/series to chart|line chart/);
    expect(text('nevent_monthly_report')).toMatch(/PDF is not returned/);
    expect(tools.some((t) => /roi_forecast|ab_variants|analytics_export/.test(t.name))).toBe(false);
  });
});

describe('who can see the tools', () => {
  it('bearer-passthrough (support bot) sees the 6 plain read tools, not the monthly report nor the export', () => {
    for (const name of RESTRICTED_READS) expect(isToolAllowedInBearerPassthrough(name), name).toBe(true);
    for (const name of [...COSTLY_READS, ...WRITES]) expect(isToolAllowedInBearerPassthrough(name), name).toBe(false);
  });

  it('read-only OAuth clients see the 6 plain read tools, not the monthly report nor the export', () => {
    for (const name of RESTRICTED_READS) expect(isToolAllowedForReadOnlyClient(name), name).toBe(true);
    for (const name of [...COSTLY_READS, ...WRITES]) expect(isToolAllowedForReadOnlyClient(name), name).toBe(false);
  });

  it('the monthly report may start a platform-cost generation: in both exclusion sets, yet still a READ tool for normal sessions', () => {
    expect(EXCLUDED_TOOLS_BEARER_PASSTHROUGH.has('nevent_monthly_report')).toBe(true);
    expect(EXCLUDED_TOOLS_READONLY_CLIENT.has('nevent_monthly_report')).toBe(true);
    expect(getToolOperationType('nevent_monthly_report')).toBe('READ');
    for (const principalType of ['HUMAN', 'SERVICE'] as const) {
      for (const mode of ['off', 'human'] as const) {
        expect(isToolAllowedForSession('nevent_monthly_report', { principalType }, mode), `${principalType}/${mode}`).toBe(false);
      }
    }
  });

  it('the export is in both exclusion sets and in no write allowlist, so not even HUMAN with writes=human gets it', () => {
    expect(EXCLUDED_TOOLS_BEARER_PASSTHROUGH.has('nevent_export')).toBe(true);
    expect(EXCLUDED_TOOLS_READONLY_CLIENT.has('nevent_export')).toBe(true);
    expect(BEARER_WRITE_ALLOWLIST_HUMAN.has('nevent_export')).toBe(false);
    for (const principalType of ['HUMAN', 'SERVICE'] as const) {
      for (const mode of ['off', 'human'] as const) {
        expect(isToolAllowedForSession('nevent_export', { principalType }, mode), `${principalType}/${mode}`).toBe(false);
      }
    }
  });

  it('an unfiltered (admin) session lists the 8 tools', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of Object.keys(PHASE4)) expect(names, name).toContain(name);
  });
});

describe('client separation and routes', () => {
  const dir = new URL('../tools/', import.meta.url);
  const PHASE4_FILES = ['ai-analytics.ts', 'app-activity.ts', 'ai-projections.ts'];

  it('the read files never import the write client; only data-export.ts does, and it registers a WRITE tool', () => {
    for (const file of PHASE4_FILES) expect(readFileSync(new URL(file, dir), 'utf-8'), file).not.toContain('write-api');
    const exportSource = readFileSync(new URL('data-export.ts', dir), 'utf-8');
    expect(exportSource).toContain("from '../clients/write-api.js'");
    expect(getToolOperationType('nevent_export')).toBe('WRITE');
    // The general rule: any tool file importing the write client registers WRITE / DELETE tools only.
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(new URL(file, dir), 'utf-8');
      if (!/from '\.\.\/clients\/write-api\.js'/.test(source)) continue;
      const tools = [...source.matchAll(/^\s+'(nevent_[a-z_]+)',$/gm)].map((m) => m[1]!);
      for (const t of tools) expect(getToolOperationType(t), `${file}: ${t}`).not.toBe('READ');
    }
  });

  it('no phase 4 read needs a POST: the compute-only allow-list did not grow and no file calls it', () => {
    expect([...COMPUTE_POST_ALLOWED_PATHS]).toEqual(['/segments/compare']);
    for (const file of [...PHASE4_FILES, 'data-export.ts']) {
      const source = readFileSync(new URL(file, dir), 'utf-8');
      expect(source, file).not.toContain('nevApiComputePost(');
      expect(source, file).not.toContain('dataApiPost(');
    }
  });

  it('none of the routes the audit rejected is in the code (comments aside)', () => {
    for (const file of [...PHASE4_FILES, 'data-export.ts']) {
      const code = readFileSync(new URL(file, dir), 'utf-8')
        .split('\n')
        .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
        .join('\n');
      for (const route of REJECTED_ROUTES) expect(code, `${file}: ${route}`).not.toContain(route);
    }
  });

  it('every call the phase 4 tools make is a GET to nev-api (never nev-data-api directly)', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupAi(impl);
    const probes: Array<[string, Record<string, unknown>]> = [
      ['nevent_churn_risk', {}],
      ['nevent_best_send_time', {}],
      ['nevent_best_send_time', { view: 'breakdown' }],
      ['nevent_campaign_benchmark', {}],
      ['nevent_campaign_benchmark', { view: 'pulse', campaign_id: 'c1' }],
      ['nevent_anomalies', {}],
      ['nevent_anomalies', { view: 'stats' }],
      ['nevent_template_history', { template_id: 't1' }],
      ['nevent_template_history', { template_id: 't1', view: 'analyses' }],
      ['nevent_monthly_report', { year: 2026, month: 11 }],
      ['nevent_app_activity', {}],
      ['nevent_app_activity', { view: 'realtime' }],
      ['nevent_export', { kind: 'attendants', event_id: 'e1' }],
    ];
    for (const [name, args] of probes) await server.invoke(name, args);
    expect(calls.length).toBeGreaterThanOrEqual(probes.length);
    for (const c of calls) {
      expect(c.method, c.url.pathname).toBe('GET');
      expect(c.url.origin, c.url.pathname).toBe('https://api.nevent.es');
    }
  });
});

describe('operation-mode guard (real, default READ_ONLY)', () => {
  it('the export is denied in the default mode and the reads are allowed', async () => {
    const mod = (await import('../config/operation-mode.js')) as unknown as { realIsOperationAllowed: (n: string) => boolean };
    expect(mod.realIsOperationAllowed('nevent_export')).toBe(false);
    for (const name of READS) expect(mod.realIsOperationAllowed(name), name).toBe(true);
  });
});

describe('input validation (before any backend call)', () => {
  it('rejects malformed values', async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['nevent_churn_risk', { limit: 51 }],
      ['nevent_churn_risk', { risk_level: 'LOW' }],
      ['nevent_best_send_time', { view: 'forecast' }],
      ['nevent_campaign_benchmark', { view: 'pulse', campaign_id: '../x' }],
      ['nevent_campaign_benchmark', { view: 'pulse', campaign_id: '..' }],
      ['nevent_anomalies', { view: 'severity', severity: 'EXTREME' }],
      ['nevent_anomalies', { limit: 0 }],
      ['nevent_template_history', { template_id: 'a/b' }],
      ['nevent_template_history', { template_id: '.' }],
      ['nevent_template_history', { template_id: 't', page_size: 21 }],
      ['nevent_monthly_report', { year: 1999, month: 1 }],
      ['nevent_monthly_report', { year: 2026, month: 13 }],
      ['nevent_app_activity', { from: '28/11/2026' }],
      ['nevent_app_activity', { event_id: '..' }],
      ['nevent_export', { kind: 'contacts', confirmed: true }],
      ['nevent_export', { kind: 'attendants', event_id: '..', confirmed: true }],
      ['nevent_export', { kind: 'segment_members', segment_id: 'a/b', confirmed: true }],
      ['nevent_export', { kind: 'attendants', event_id: 'e1', confirmed: 'yes' }],
    ];
    for (const [name, args] of bad) {
      expect((await client.callTool({ name, arguments: args })).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });
});

describe('documentation', () => {
  it('instructions and help mention every phase 4 tool; the export asks for confirmation', async () => {
    for (const name of Object.keys(PHASE4)) expect(NEVENT_MCP_INSTRUCTIONS).toContain(name);
    const help = await client.callTool({ name: 'nevent_help', arguments: { topic: 'insights' } });
    const guidance = JSON.parse((help.content as Array<{ text: string }>)[0]!.text).guidance as string;
    for (const name of Object.keys(PHASE4)) expect(guidance, name).toContain(name);
    expect(guidance).toMatch(/Charts/);
    const index = JSON.parse(((await client.callTool({ name: 'nevent_help', arguments: {} })).content as Array<{ text: string }>)[0]!.text).guidance as string;
    for (const word of ['insights', 'Informe mensual', 'Riesgo de fuga', 'Exportar a Excel']) expect(index).toContain(word);
  });

  it('no text claims the monthly report never runs an LLM: description, help and instructions say it may start one generation', async () => {
    const tools = (await client.listTools()).tools;
    const description = tools.find((t) => t.name === 'nevent_monthly_report')!.description!;
    expect(description).toMatch(/START one background generation/);
    expect(description).toMatch(/not request many months in a loop/);
    const help = await client.callTool({ name: 'nevent_help', arguments: { topic: 'insights' } });
    const guidance = JSON.parse((help.content as Array<{ text: string }>)[0]!.text).guidance as string;
    expect(guidance).toMatch(/MAY START one background generation/);
    expect(guidance).not.toMatch(/none of them runs a new AI analysis, spends AI quota or sends anything/);
    expect(NEVENT_MCP_INSTRUCTIONS).toMatch(/never loop over months/);
    expect(NEVENT_MCP_INSTRUCTIONS).not.toMatch(/never run a new AI analysis\./);
    const root = new URL('../../', import.meta.url);
    expect(readFileSync(new URL('src/tools/ai-analytics.ts', root), 'utf8')).not.toMatch(/no LLM call and no write on the routes used here/);
    expect(readFileSync(new URL('CHANGELOG.md', root), 'utf8')).not.toMatch(/No tool runs an LLM/);
  });
});
