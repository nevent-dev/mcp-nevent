/**
 * Improvements to existing tools: timeZone / reporting currency (analytics query, campaign report),
 * dimension_values level, threshold_currency in segment criteria, campaign metrics views.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { z } from 'zod';
import { DataClient } from '../clients/data-client.js';
import { registerAnalyticsTools } from '../tools/analytics.js';
import { registerCampaignMetricsTools } from '../tools/campaign-metrics.js';
import { AnalyticsQuerySchema, CampaignReportSchema, DimensionValuesSchema, SegmentDefinitionSchema } from '../schemas/analytics.js';
import { API, DATA, makeMockServer, routedFetch, parse, errorOf, dataEnvelope } from './helpers/coverage-harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

function setup(routes: Record<string, unknown>) {
  const { impl, calls } = routedFetch(routes);
  vi.stubGlobal('fetch', impl);
  const dataClient = new DataClient({ baseUrl: DATA, jwtToken: 'jwt' });
  const server = makeMockServer();
  registerAnalyticsTools(server as never, dataClient);
  registerCampaignMetricsTools(server as never, dataClient, API);
  return { server, calls };
}

describe('campaign report: timeZone and reporting currency', () => {
  const route = `POST ${DATA}/analytics/campaign-report`;

  it('keeps the body unchanged without the new params', async () => {
    const { server, calls } = setup({ [route]: dataEnvelope({}) });
    await server.invoke('nevent_campaign_report', { year: 2026, month: 5 });
    expect(calls[0]!.body).toEqual({ year: 2026, month: 5 });
  });

  it('sends timeZone and a valuation in scale 2', async () => {
    const { server, calls } = setup({ [route]: dataEnvelope({}) });
    await server.invoke('nevent_campaign_report', { year: 2026, month: 5, timeZone: 'Europe/Madrid', reporting_currency: 'SAR' });
    expect(calls[0]!.body).toEqual({ year: 2026, month: 5, timeZone: 'Europe/Madrid', valuation: { currency: 'SAR', scale: 2, contextVersion: null } });
  });

  it('validates time zone and currency shapes', () => {
    const schema = z.object(CampaignReportSchema);
    expect(schema.safeParse({ year: 2026, month: 5, timeZone: 'America/Argentina/Buenos_Aires', reporting_currency: 'EUR' }).success).toBe(true);
    expect(schema.safeParse({ year: 2026, month: 5, timeZone: 'not a zone' }).success).toBe(false);
    expect(schema.safeParse({ year: 2026, month: 5, reporting_currency: 'sar' }).success).toBe(false);
  });
});

describe('analytics query: timeZone and reporting currency', () => {
  const route = `POST ${DATA}/analytics/query`;

  it('forwards timeZone, weekStart and valuation only when given', async () => {
    const { server, calls } = setup({ [route]: dataEnvelope({ data: [], metadata: {} }) });
    await server.invoke('nevent_analytics_query', { collection: 'purchases', limit: 10 });
    expect(calls[0]!.body).not.toHaveProperty('timeZone');
    expect(calls[0]!.body).not.toHaveProperty('valuation');
    await server.invoke('nevent_analytics_query', { collection: 'purchases', limit: 10, timeZone: 'Europe/Madrid', weekStart: 'MONDAY', reporting_currency: 'SAR' });
    expect(calls[1]!.body).toMatchObject({ timeZone: 'Europe/Madrid', weekStart: 'MONDAY', valuation: { currency: 'SAR', scale: 2, contextVersion: null } });
  });

  it('exposes the params in the schema', () => {
    expect(Object.keys(AnalyticsQuerySchema)).toEqual(expect.arrayContaining(['timeZone', 'weekStart', 'reporting_currency']));
  });
});

describe('dimension values level', () => {
  const route = `POST ${DATA}/dimensions/values`;

  it('sends level (and search_term, which nev-data-api reads)', async () => {
    const { server, calls } = setup({ [route]: { success: true, values: [], has_more: false } });
    await server.invoke('nevent_dimension_values', { criterion_id: 'shop_purchase', search: 'camis', level: 'collection' });
    expect(calls[0]!.body).toMatchObject({ criterion_id: 'shop_purchase', search_term: 'camis', level: 'collection' });
  });

  it('omits level when not given and rejects unknown levels', async () => {
    const { server, calls } = setup({ [route]: { success: true, values: [] } });
    await server.invoke('nevent_dimension_values', { criterion_id: 'country' });
    expect(calls[0]!.body).not.toHaveProperty('level');
    expect(z.object(DimensionValuesSchema).safeParse({ criterion_id: 'x', level: 'galaxy' }).success).toBe(false);
  });
});

describe('segment criteria: threshold_currency', () => {
  it('is kept by the schema (it used to be stripped) and validated', () => {
    const criterion = { criterion_id: 'total_spent', operator: 'gte', value: 200, threshold_currency: 'SAR' };
    const parsed = SegmentDefinitionSchema.parse({ stanzas: [{ criteria: [criterion] }] });
    expect(parsed.stanzas[0]!.criteria[0]).toMatchObject({ threshold_currency: 'SAR' });
    expect(SegmentDefinitionSchema.safeParse({ stanzas: [{ criteria: [{ ...criterion, threshold_currency: 'sar' }] }] }).success).toBe(false);
  });

  it('reaches nev-data-api in the preview body', async () => {
    const { server, calls } = setup({ [`POST ${DATA}/segments/preview`]: { estimated_fan_count: 1, sample_fans: [] } });
    await server.invoke('nevent_segment_preview', {
      definition: { stanzas: [{ criteria: [{ criterion_id: 'total_spent', operator: 'gte', value: 200, threshold_currency: 'SAR' }] }] },
    });
    expect((calls[0]!.body as Json).definition.stanzas[0].criteria[0].threshold_currency).toBe('SAR');
  });
});

describe('nevent_get_campaign_metrics views', () => {
  it('summary is unchanged (same endpoint, same response shape)', async () => {
    const { server, calls } = setup({ [`GET ${API}/campaigns/c1/metrics`]: { totalSent: 10 } });
    const out = parse(await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1' }));
    expect(calls[0]!.url.pathname).toBe('/campaigns/c1/metrics');
    expect(out).toEqual({ totalSent: 10 });
  });

  it('sms_stats reads /sms-metrics/campaign/{id}/stats', async () => {
    const { server, calls } = setup({ [`GET ${API}/sms-metrics/campaign/c1/stats`]: { total: 5, delivered: 4, deliveryRate: 80 } });
    const out = parse(await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', view: 'sms_stats' })) as Json;
    expect(calls[0]!.url.pathname).toBe('/sms-metrics/campaign/c1/stats');
    expect(out.data.deliveryRate).toBe(80);
    expect(out.view).toBe('sms_stats');
  });

  it.each([
    ['push_timeline', 'push-analytics'],
    ['sms_timeline', 'sms-analytics'],
  ])('%s calls /campaigns/{id}/%s with ISO date-times and aggregation', async (view, path) => {
    const { server, calls } = setup({ [`GET ${API}/campaigns/c1/${path}`]: { series: [] } });
    await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', view, start_date: '2026-05-01', end_date: '2026-05-07', aggregation: 'HOURLY', event_type: 'Clicked' });
    const q = calls[0]!.url.searchParams;
    expect(q.get('startDate')).toBe('2026-05-01T00:00:00');
    expect(q.get('endDate')).toBe('2026-05-07T23:59:59');
    expect(q.get('aggregationType')).toBe('HOURLY');
    expect(q.get('eventType')).toBe('Clicked');
  });

  it('defaults to DAILY and validates dates, window and stray params', async () => {
    const { server, calls } = setup({ [`GET ${API}/campaigns/c1/push-analytics`]: {} });
    await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', view: 'push_timeline', start_date: '2026-05-01', end_date: '2026-05-02' });
    expect(calls[0]!.url.searchParams.get('aggregationType')).toBe('DAILY');

    expect(errorOf(await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', view: 'sms_timeline' })).code).toBe('dates_required');
    expect(errorOf(await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', view: 'sms_timeline', start_date: '2026-05-10', end_date: '2026-05-01' })).code).toBe('invalid_date_range');
    expect(errorOf(await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', view: 'sms_timeline', start_date: '2026-01-01', end_date: '2026-12-31' })).code).toBe('invalid_date_range');
    expect(errorOf(await server.invoke('nevent_get_campaign_metrics', { campaign_id: 'c1', aggregation: 'DAILY' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(1);
  });
});
