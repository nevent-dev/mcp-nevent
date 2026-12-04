/**
 * Coverage phase 4: the AI and advanced analytics read tools, the app activity tool and the export.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { API, DATA, EVENT_ID, routedFetch, setupAi, parse, errorOf, status, tokenOf, previewThenConfirm as confirmedCall, jsonResponse, makeMockServer, TEST_SESSION_JWT } from './helpers/coverage-harness.js';
import { DataClient } from '../clients/data-client.js';
import { logger } from '../logger.js';
import { applyLoggingToServer, type ToolCallLogger } from '../tools/logging.js';
import { registerExportTool } from '../tools/data-export.js';
import { num, projectMonthlyReport } from '../tools/ai-projections.js';
import { checkMonthlyReportWindow } from '../tools/ai-analytics.js';

vi.mock('../config/operation-mode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/operation-mode.js')>();
  return { ...actual, isOperationAllowed: () => true };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Json = Record<string, any>;

const prediction = (userId: string, riskLevel: string, riskScore: number, factorNames: string[]) => ({
  id: `p-${userId}`,
  tenantId: 't',
  userId,
  riskLevel,
  riskScore,
  predictedAt: '2026-12-04T04:00:00Z',
  validUntil: '2026-12-11T04:00:00Z',
  factors: factorNames.map((name) => ({ name, weight: 0.3, value: 0.8, description: `${name} high` })),
});

describe('num()', () => {
  it('reads numbers, percent strings and a decimal comma', () => {
    expect(num('21.30%')).toBe(21.3);
    expect(num('21,30%')).toBe(21.3);
    expect(num(' 7,5 ')).toBe(7.5);
    expect(num(4)).toBe(4);
    expect(num('n/a')).toBeUndefined();
  });
});

describe('nevent_churn_risk', () => {
  const list = [
    prediction('u1', 'CRITICAL', 0.95, ['days_since_last_open', 'bounce_count']),
    prediction('u2', 'HIGH', 0.7, ['days_since_last_open']),
    prediction('u3', 'HIGH', 0.65, ['open_rate_decline']),
  ];

  it('admin session: aggregates plus the top contacts, highest score first', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/predictive/churn/high-risk`]: list });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_churn_risk', { limit: 2 })) as Json;
    expect(out.total_at_risk).toBe(3);
    expect(out.by_risk_level).toEqual([{ risk_level: 'CRITICAL', contacts: 1 }, { risk_level: 'HIGH', contacts: 2 }]);
    expect(out.factor_frequency[0]).toEqual({ factor: 'days_since_last_open', contacts: 2 });
    expect(out.risk_score_distribution).toHaveLength(10);
    expect(out.top_contacts.map((c: Json) => c.user_id)).toEqual(['u1', 'u2']);
    expect(out.truncated).toBe(true);
    expect(out.top_contacts[0]).not.toHaveProperty('tenantId');
  });

  it('restricted session (masking on, also the fail-closed default): counts only, no contact id anywhere', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/predictive/churn/high-risk`]: list });
    const { server } = setupAi(impl, undefined, true);
    const out = parse(await server.invoke('nevent_churn_risk', {})) as Json;
    expect(out.contacts_hidden).toBe(true);
    expect(out.by_risk_level).toHaveLength(2);
    expect(JSON.stringify(out)).not.toMatch(/u1|u2|u3|userId|user_id/);
  });

  it('restricted session with a filter and a limit: still counts only', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/predictive/churn/high-risk`]: list });
    const { server } = setupAi(impl, undefined, true);
    const out = parse(await server.invoke('nevent_churn_risk', { risk_level: 'CRITICAL', limit: 50 })) as Json;
    expect(out.contacts_hidden).toBe(true);
    expect(out.top_contacts).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/u1|userId|user_id/);
  });

  it('risk_level filters the list but not the counts; an empty answer explains why', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/predictive/churn/high-risk`]: list });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_churn_risk', { risk_level: 'CRITICAL' })) as Json;
    expect(out.total_at_risk).toBe(1);
    expect(out.by_risk_level).toHaveLength(2);

    const empty = routedFetch({ [`GET ${API}/ai/predictive/churn/high-risk`]: [] });
    const { server: s2 } = setupAi(empty.impl);
    const none = parse(await s2.invoke('nevent_churn_risk', {})) as Json;
    expect(none.total_at_risk).toBe(0);
    expect(none.note).toMatch(/nightly/);
  });

  it('only reads the stored list: one GET, never the per-user or batch (writing) routes', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/ai/predictive/churn/high-risk`]: list });
    const { server } = setupAi(impl);
    await server.invoke('nevent_churn_risk', {});
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('GET');
  });
});

describe('nevent_best_send_time', () => {
  it('recommendation: percent open rate, based_on_data true', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/ai/strategy/send-time`]: { dayOfWeek: 'THURSDAY', hour: 18, timezone: 'Europe/Madrid', confidence: 0.8, reason: 'Based on 5 campaigns', historicalOpenRate: 0.2345 },
    });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_best_send_time', {})) as Json;
    expect(out).toMatchObject({ day_of_week: 'THURSDAY', hour: 18, confidence: 0.8, historical_open_rate_pct: 23.45, based_on_data: true });
    expect(out.note).toBeUndefined();
  });

  it('confidence 0 is flagged as the built-in default, not a finding', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/ai/strategy/send-time`]: { dayOfWeek: 'TUESDAY', hour: 10, timezone: 'Europe/Madrid', confidence: 0.0, reason: 'No historical data available.', historicalOpenRate: 0.0 },
    });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_best_send_time', {})) as Json;
    expect(out.based_on_data).toBe(false);
    expect(out.note).toMatch(/default/);
  });

  it('breakdown: two ordered, chart-ready series in percent', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/ai/strategy/send-time/analysis`]: { byHour: { '18': 0.3, '9': 0.1 }, byDay: { FRIDAY: 0.25, MONDAY: 0.15 } },
    });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_best_send_time', { view: 'breakdown' })) as Json;
    expect(out.by_hour).toEqual([{ hour: 9, open_rate_pct: 10 }, { hour: 18, open_rate_pct: 30 }]);
    expect(out.by_day).toEqual([{ day_of_week: 'MONDAY', open_rate_pct: 15 }, { day_of_week: 'FRIDAY', open_rate_pct: 25 }]);
  });
});

describe('nevent_campaign_benchmark', () => {
  it('benchmark: the formatted strings become numbers', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/campaign-analytics/benchmark`]: { avgOpenRate: '21.30%', avgClickRate: '2.50%', avgBounceRate: '1.10%', avgClickToOpenRate: '11.73%', campaignCount: 12, period: '90 days' },
    });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_campaign_benchmark', {})) as Json;
    expect(out.average).toEqual({ open_rate_pct: 21.3, click_rate_pct: 2.5, bounce_rate_pct: 1.1, click_to_open_rate_pct: 11.73 });
    expect(out.series).toContainEqual({ metric: 'open_rate_pct', value: 21.3 });
    expect(out.campaigns_in_period).toBe(12);
  });

  const pulse = {
    campaignId: 'c1',
    campaignName: 'Big Night',
    campaignSubject: 'Tickets',
    templateId: 'c1',
    sentAt: '2026-11-20T10:00:00',
    totalRecipients: 1000,
    metrics: { campaignId: 'c1', tenantId: 'SECRET-TENANT', totalSent: 1000, uniqueOpens: 300, openRate: 30, clickRate: 4, clickToOpenRate: 13.3, bounceRate: 1, unsubscribeRate: 0.2, purchases: 5, revenue: 12345 },
    benchmark: { avgOpenRate: 21, avgClickRate: 2.5, avgBounceRate: 1.5, avgClickToOpenRate: 11, openRateComparison: 'above', clickRateComparison: 'above', bounceRateComparison: 'below', clickToOpenComparison: 'above', openRatePercentile: 85, clickRatePercentile: 80, totalCampaignsCompared: 12 },
    platformBenchmark: { platformMedianOpenRate: 20, openRatePosition: 'above', platformMedianClickRate: 2, clickRatePosition: 'above' },
    insights: { insights: ['Good subject'], recommendations: ['Send earlier'], performanceSummary: 'Strong', metricsSnapshot: { tenantId: 'SECRET-TENANT' }, aiModel: 'gemini' },
    anomalies: [{ id: 'a1', campaignId: 'c1', anomalyType: 'SPIKE', metric: 'openRate', severity: 'LOW', expectedValue: 20, actualValue: 30, deviationPercent: 50, description: 'x', tenantId: 'SECRET-TENANT' }],
    templatePerformance: { templateName: 'T', campaignsUsed: 999 },
    healthScore: 82,
    healthLevel: 'GOOD',
    executiveSummary: 'All good',
    generatedAt: '2026-12-04T10:00:00',
  };

  it('pulse: comparison rows are chart-ready and nothing outside the allow-list leaks', async () => {
    const { impl } = routedFetch({ [`GET ${API}/campaign-analytics/c1/pulse`]: pulse });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_campaign_benchmark', { view: 'pulse', campaign_id: 'c1' })) as Json;
    expect(out.campaign).toMatchObject({ id: 'c1', name: 'Big Night' });
    expect(out.health).toMatchObject({ score: 82, level: 'GOOD' });
    expect(out.comparison[0]).toMatchObject({ metric: 'open_rate_pct', campaign: 30, organization_average: 21, platform_median: 20, versus_organization: 'above', percentile: 85 });
    expect(out.anomalies[0]).toMatchObject({ id: 'a1', severity: 'LOW' });
    expect(JSON.stringify(out)).not.toMatch(/SECRET-TENANT|revenue|campaignsUsed|metricsSnapshot|aiModel/);
  });

  it('pulse needs campaign_id, benchmark rejects it, the campaign id is encoded', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/campaign-analytics/benchmark`]: {} });
    const { server } = setupAi(impl);
    expect(errorOf(await server.invoke('nevent_campaign_benchmark', { view: 'pulse' })).code).toBe('campaign_id_required');
    expect(errorOf(await server.invoke('nevent_campaign_benchmark', { campaign_id: 'c1' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  it('never calls the analyze (POST, LLM, writing) route', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/campaign-analytics/c1/pulse`]: pulse });
    const { server } = setupAi(impl);
    await server.invoke('nevent_campaign_benchmark', { view: 'pulse', campaign_id: 'c1' });
    expect(calls.every((c) => c.method === 'GET' && !c.url.pathname.endsWith('/analyze'))).toBe(true);
  });
});

describe('benchmark and send time edge cases', () => {
  it('no campaigns in 90 days: no averages, a note instead of "0.00%" rates', async () => {
    const { impl } = routedFetch({ [`GET ${API}/campaign-analytics/benchmark`]: { avgOpenRate: '0.00%', avgClickRate: '0.00%', avgBounceRate: '0.00%', avgClickToOpenRate: '0.00%', campaignCount: 0, period: '90 days' } });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_campaign_benchmark', {})) as Json;
    expect(out.average).toBeUndefined();
    expect(out.series).toBeUndefined();
    expect(out.note).toMatch(/No campaigns/);
  });

  it('a recommendation without confidence is not called a default', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/strategy/send-time`]: { dayOfWeek: 'FRIDAY', hour: 19 } });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_best_send_time', {})) as Json;
    expect(out.based_on_data).toBeUndefined();
    expect(out.note).toBeUndefined();
  });
});

describe('nevent_anomalies', () => {
  const anomalies = Array.from({ length: 30 }, (_, i) => ({
    id: `a${i}`, campaignId: 'c1', campaignName: 'C', detectedAt: '2026-12-01T00:00:00Z', anomalyType: 'DROP', metric: 'openRate', severity: 'HIGH',
    expectedValue: 20, actualValue: 10, deviationPercent: -50, zScore: -3.2, description: 'drop', resolved: false, tenantId: 'SECRET',
  }));

  it('list: capped with the real total', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/anomalies`]: anomalies });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_anomalies', { limit: 5 })) as Json;
    expect(out.anomalies).toHaveLength(5);
    expect(out.total).toBe(30);
    expect(out.truncated).toBe(true);
    expect(JSON.stringify(out)).not.toContain('SECRET');
  });

  it('campaign view keeps the NEWEST anomalies when it cuts the list', async () => {
    const rows = ['2026-11-01', '2026-12-03', '2026-11-20'].map((d, i) => ({ id: `x${i}`, detectedAt: `${d}T00:00:00Z`, severity: 'LOW' }));
    const { impl } = routedFetch({ [`GET ${API}/ai/anomalies/campaign/c1`]: rows });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_anomalies', { view: 'campaign', campaign_id: 'c1', limit: 2 })) as Json;
    expect(out.anomalies.map((a: Json) => a.id)).toEqual(['x1', 'x2']);
  });

  it('stats become an array to chart', async () => {
    const { impl } = routedFetch({ [`GET ${API}/ai/anomalies/stats`]: { total: 7, bySeverity: { CRITICAL: 1, HIGH: 2, MEDIUM: 4, LOW: 0 } } });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_anomalies', { view: 'stats' })) as Json;
    expect(out.by_severity).toEqual([{ severity: 'CRITICAL', count: 1 }, { severity: 'HIGH', count: 2 }, { severity: 'MEDIUM', count: 4 }, { severity: 'LOW', count: 0 }]);
  });

  it('campaign and severity views build the right path; missing params are refused before any call', async () => {
    const { impl, calls } = routedFetch({
      [`GET ${API}/ai/anomalies/campaign/c1`]: [],
      [`GET ${API}/ai/anomalies/severity/HIGH`]: [],
    });
    const { server } = setupAi(impl);
    await server.invoke('nevent_anomalies', { view: 'campaign', campaign_id: 'c1' });
    await server.invoke('nevent_anomalies', { view: 'severity', severity: 'HIGH' });
    expect(calls.map((c) => c.url.pathname)).toEqual(['/ai/anomalies/campaign/c1', '/ai/anomalies/severity/HIGH']);
    expect(errorOf(await server.invoke('nevent_anomalies', { view: 'campaign' })).code).toBe('campaign_id_required');
    expect(errorOf(await server.invoke('nevent_anomalies', { view: 'severity' })).code).toBe('severity_required');
    expect(errorOf(await server.invoke('nevent_anomalies', { view: 'stats', limit: 3 })).code).toBe('param_not_applicable');
  });
});

describe('nevent_template_history', () => {
  it('versions: no HTML or MJML, hash shortened', async () => {
    const { impl } = routedFetch({
      [`GET ${API}/templates/t1/versions`]: [
        { id: 'v2', templateId: 't1', tenantId: 'SECRET', contentHash: 'abcdef1234567890abcdef', htmlBody: '<html>BIG</html>', mjmlBody: '<mjml>BIG</mjml>', format: 'MJML', createdAt: '2026-12-01T00:00:00Z', createdBy: 'user1', templateContentRevision: 3 },
      ],
    });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_template_history', { template_id: 't1' })) as Json;
    expect(out.versions[0]).toMatchObject({ id: 'v2', created_by: 'user1', revision: 3, content_hash: 'abcdef123456' });
    expect(JSON.stringify(out)).not.toMatch(/BIG|SECRET|htmlBody|mjmlBody/);
  });

  const analysis = {
    id: 'an1', templateId: 't1', tenantId: 'SECRET', analysisVersion: 2, requestedBy: 'user-9', createdAt: '2026-12-02T00:00:00Z',
    result: {
      objective: 'CONVERSION',
      scorecard: { overallScore: 78, responsiveScore: 80, accessibilityScore: 70, brandComplianceScore: 90, ctaEffectivenessScore: 75, deliverabilityScore: 85, summary: 'Decent', issues: ['Low contrast'] },
      compliance: { passCount: 8, failCount: 1, totalChecks: 9, checks: [{ title: 'Unsubscribe link', passed: false, evidence: '<a href=secret>' }, { title: 'Alt text', passed: true }] },
      actions: [{ title: 'Add alt text', priority: 'HIGH', effort: 'LOW', type: 'A11Y', whyItMatters: 'Screen readers', whatToChange: 'Add alt', mjmlEvidence: '<mj-image src=SECRETMJML>', beforeAfter: { before: 'x', after: 'y' } }],
      aiModel: 'gemini',
    },
  };

  it('analyses: scores as a series, no evidence snippets, no author', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/templates/t1/analyses`]: { content: [analysis], totalElements: 1, totalPages: 1, number: 0 } });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_template_history', { template_id: 't1', view: 'analyses', page_size: 5 })) as Json;
    expect(calls[0]!.url.searchParams.get('size')).toBe('5');
    expect(out.analyses[0]).toMatchObject({ analysis_version: 2, scores: { overall: 78, deliverability: 85 }, compliance: { passed: 8, failed: 1, total: 9 } });
    expect(out.analyses[0]).not.toHaveProperty('actions');
    expect(JSON.stringify(out)).not.toMatch(/SECRET|user-9|requestedBy/);
  });

  it('latest_analysis: actions and failed checks without the MJML evidence; none stored is not an error', async () => {
    const { impl } = routedFetch({ [`GET ${API}/templates/t1/analyses/latest`]: analysis, [`GET ${API}/templates/t2/analyses/latest`]: status(404, { message: 'none' }) });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_template_history', { template_id: 't1', view: 'latest_analysis' })) as Json;
    expect(out.analysis.actions[0]).toMatchObject({ title: 'Add alt text', priority: 'HIGH' });
    expect(out.analysis.failed_checks).toEqual(['Unsubscribe link']);
    expect(JSON.stringify(out)).not.toMatch(/SECRETMJML|secret|beforeAfter/);
    const none = parse(await server.invoke('nevent_template_history', { template_id: 't2', view: 'latest_analysis' })) as Json;
    expect(none.analysis).toBeNull();
  });

  it('never calls the analyze (POST, LLM, writing) route; dot-only ids are rejected by the schema', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/templates/t1/versions`]: [] });
    const { server } = setupAi(impl);
    await server.invoke('nevent_template_history', { template_id: 't1' });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const { TemplateHistorySchema } = await import('../schemas/ai-analytics.js');
    expect(TemplateHistorySchema.template_id.safeParse('..').success).toBe(false);
    expect(TemplateHistorySchema.template_id.safeParse('.').success).toBe(false);
    expect(TemplateHistorySchema.template_id.safeParse('a/b').success).toBe(false);
    expect(TemplateHistorySchema.template_id.safeParse('abc123').success).toBe(true);
  });
});

describe('nevent_monthly_report', () => {
  const report = {
    tenantId: 'SECRET',
    status: 'COMPLETE',
    hasPdf: true,
    regional: { timeZone: 'Europe/Madrid' },
    computed: {
      totalRevenueCents: 123400, campaignsSent: 4, purchasesInfluenced: 20, roiPercent: 310, healthLevel: 'GOOD', healthScore: 80,
      openRate: 25, clickThroughRate: 3, bounceRate: 1, complaintRate: 0.01,
      vsLastMonth: { openRate: { current: 25, previous: 20, delta: 5, deltaPercent: 25, trend: 'UP', internal: 'x' }, campaignsSent: { current: 4, previous: 3, delta: 1, deltaPercent: 33.3, trend: 'UP' } },
      vsBenchmarks: { ctr: { actual: 3, benchmark: 2.5, status: 'ABOVE' } },
      campaignRanking: Array.from({ length: 20 }, (_, i) => ({ campaign_id: `c${i}`, campaign_name: `C${i}`, avg_engagement_score: i, buyer_email: 'leak@b.es', owner: 'Ana Perez', nested: { deep: 'x' }, list: [1] })),
      attributionDetails: [{ purchaseId: 'p1', email: 'a@b.es' }],
      roiByCampaign: [{ campaign_id: 'c1', roi: 3, customer_email: 'leak@b.es' }],
      segmentAnalysis: [{ segment_name: 'VIP', campaigns_using: 3, avg_open_rate: 0.3, created_by: 'Ana' }],
      detectedProblems: [{ id: 'LOW_OPEN_RATE', severity: 'HIGH', title: 'Low opens', description: 'Contact a@b.es', params: { secret: 'x' } }],
      amounts: { currency: 'EUR', converted: false },
    },
    narrative: { blockAExecutiveSummary: 'Good month', blockFRecommendations: [{ actionCode: 'X', title: 'Do Y', explanation: 'because', expectedResult: 'more', priority: 1 }] },
    tenantState: { whatsappEnabled: true, spfConfigured: true },
  };

  it('complete report: aggregates, capped scalar rows, no attribution lines, no nested loose data', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: report });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_monthly_report', { year: 2026, month: 11 })) as Json;
    expect(calls[0]!.url.searchParams.get('year')).toBe('2026');
    expect(calls[0]!.url.searchParams.get('month')).toBe('11');
    expect(out.totals).toMatchObject({ revenue_cents: 123400, campaigns_sent: 4, roi_percent: 310 });
    expect(out.campaign_ranking.rows).toHaveLength(15);
    expect(out.campaign_ranking).toMatchObject({ total: 20, truncated: true });
    expect(out.campaign_ranking.rows[0]).toEqual({ campaign_id: 'c0', campaign_name: 'C0', avg_engagement_score: 0 });
    expect(out.versus_last_month).toEqual([
      { metric: 'openRate', current: 25, previous: 20, delta: 5, deltaPercent: 25, trend: 'UP' },
      { metric: 'campaignsSent', current: 4, previous: 3, delta: 1, deltaPercent: 33.3, trend: 'UP' },
    ]);
    expect(out.versus_benchmarks).toEqual([{ metric: 'ctr', actual: 3, benchmark: 2.5, status: 'ABOVE' }]);
    expect(out.segment_analysis.rows).toEqual([{ segment_name: 'VIP', campaigns_using: 3, avg_open_rate: 0.3 }]);
    expect(out.detected_problems.rows[0]).toMatchObject({ id: 'LOW_OPEN_RATE', severity: 'HIGH' });
    // Only named keys come through, and an address quoted inside a text is masked.
    expect(JSON.stringify(out)).not.toMatch(/leak@b|Ana|secret|created_by|buyer_email|customer_email|owner/);
    expect(out.detected_problems.rows[0].description).toBe('Contact [email]');
    expect(out.narrative.recommendations[0]).toMatchObject({ title: 'Do Y' });
    expect(out.has_pdf).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/SECRET|a@b\.es|purchaseId|attribution/);
  });

  it('202 / empty body / GENERATING: asks to wait once, no loop', async () => {
    const { impl } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: status(202, '') });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_monthly_report', { year: 2026, month: 11 })) as Json;
    expect(out.status).toBe('GENERATING');
    expect(out.note).toMatch(/do not retry in a loop/);
  });

  describe('window and failed generations (review fixes)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('a future month makes no call at all', async () => {
      const { impl, calls } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: report });
      const { server } = setupAi(impl);
      for (const args of [{ year: 2027, month: 1 }, { year: 2030, month: 5 }]) {
        expect(errorOf(await server.invoke('nevent_monthly_report', args)).code).toBe('future_month');
      }
      expect(calls).toHaveLength(0);
      // The current month (Europe/Madrid) is allowed.
      expect(parse(await server.invoke('nevent_monthly_report', { year: 2026, month: 12 })).status).toBe('COMPLETE');
      expect(calls).toHaveLength(1);
    });

    it('a month older than 24 months makes no call; exactly 24 months back is allowed', async () => {
      const { impl, calls } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: report });
      const { server } = setupAi(impl);
      expect(errorOf(await server.invoke('nevent_monthly_report', { year: 2024, month: 11 })).code).toBe('month_too_old');
      expect(errorOf(await server.invoke('nevent_monthly_report', { year: 2020, month: 1 })).code).toBe('month_too_old');
      expect(calls).toHaveLength(0);
      const edge = parse(await server.invoke('nevent_monthly_report', { year: 2024, month: 12 })) as Json;
      expect(edge.status).toBe('COMPLETE');
      expect(calls).toHaveLength(1);
    });

    it('the window follows Europe/Madrid: 00:30 on 1 January in Madrid is already the new month', () => {
      const now = new Date('2026-12-31T23:30:00Z'); // 2027-01-01 00:30 in Madrid
      expect(checkMonthlyReportWindow(2027, 1, now)).toBeNull();
      expect(checkMonthlyReportWindow(2027, 2, now)?.error.code).toBe('future_month');
      expect(checkMonthlyReportWindow(2024, 12, now)?.error.code).toBe('month_too_old');
      expect(checkMonthlyReportWindow(2025, 1, now)).toBeNull();
    });

    it('ERROR status is an error with "do not retry", not an empty report', async () => {
      const { impl } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: { status: 'ERROR', computed: {}, narrative: {} } });
      const { server } = setupAi(impl);
      const e = errorOf(await server.invoke('nevent_monthly_report', { year: 2026, month: 11 }));
      expect(e.code).toBe('monthly_report_failed');
      expect(e.message).toMatch(/no reintentes|Do not retry/);
    });

    it('PARTIAL status keeps the figures, adds a note and returns no narrative', async () => {
      const partial = { ...report, status: 'PARTIAL', narrative: { blockAExecutiveSummary: 'Text that must not be returned' } };
      const { impl } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: partial });
      const { server } = setupAi(impl);
      const out = parse(await server.invoke('nevent_monthly_report', { year: 2026, month: 11 })) as Json;
      expect(out.status).toBe('PARTIAL');
      expect(out.totals.revenue_cents).toBe(123400);
      expect(out.note).toMatch(/partial/);
      expect(out.narrative).toBeUndefined();
      expect(JSON.stringify(out)).not.toMatch(/must not be returned/);
    });

    it('the narrative masks e-mails and phones in the summary blocks, recommendations and objectives', () => {
      const out = projectMonthlyReport({
        status: 'COMPLETE',
        narrative: {
          blockAExecutiveSummary: 'Write to ana@club.es or call 612 345 678',
          blockBRankingAnalysis: 'Best: juan@club.es',
          blockEProblemsNarrative: 'Complaints from +34 612345678',
          blockFRecommendations: [{ title: 'Email pepe@club.es', explanation: 'phone 612345678', expectedResult: 'x', priority: 1, internal: 'no' }],
          blockFObjectives: [{ description: 'Reach lola@club.es', currentValue: '1', targetValue: '2', other: 'no' }],
        },
      }) as Json;
      const text = JSON.stringify(out.narrative);
      expect(text).not.toMatch(/@club\.es|612 ?345 ?678/);
      expect(text).toMatch(/\[email\]/);
      expect(text).toMatch(/\[phone\]/);
      expect(out.narrative.recommendations[0]).toEqual({ title: 'Email [email]', explanation: 'phone [phone]', expectedResult: 'x', priority: 1 });
      expect(out.narrative.objectives[0]).not.toHaveProperty('other');
    });
  });

  it('feature off: a clear not-available answer, and the PDF route is never called', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/campaign-reports/monthly`]: status(404, { message: 'nope' }) });
    const { server } = setupAi(impl);
    expect(errorOf(await server.invoke('nevent_monthly_report', { year: 2026, month: 11 })).code).toBe('monthly_report_unavailable');
    expect(calls.some((c) => c.url.pathname.includes('pdf'))).toBe(false);
  });
});

describe('nevent_app_activity', () => {
  const v3 = {
    contractVersion: 3,
    window: { from: '2026-11-28', to: '2026-11-29', offsetHours: 6, operationalTimeZone: 'Europe/Madrid' },
    timeZone: 'Europe/Madrid',
    coverage: { missingDays: ['2026-11-29'], shardMetadata: 'verified' },
    summary: { status: 'ok', window: {}, activeUsers: 500, sessions: 900, logins: 400, totalEvents: 20000, agendaSaves: 300 },
    adoption: { status: 'ok', appUsers: 500, crmMatchedUsers: 350, matchRate: 0.7, sessions: 900, logins: 400 },
    platforms: { status: 'ok', rows: [{ platform: 'iOS', users: 300, events: 12000 }, { platform: 'Android', users: 200, events: 8000 }] },
    push_device: { status: 'error', errorCode: 'BLOCK_QUERY_FAILED' },
    sponsors: { status: 'ok', rows: [{ sponsor_id: 'cola', display_name: 'Cola', stages: ['a'], impressions: 1000, reach: 400, dwell_ms: 5000, dwell_users: 100 }] },
    artists: { status: 'ok', rows: [{ artist_id: 'x', artist_name: 'DJ X', adds: 50, removes: 5, net: 45, savers: 40, opens: 90, open_users: 60 }] },
    map_pois: { status: 'ok', rows: [{ item_id: 'p1', name: 'Bar', classification: 'food', taps: 12 }] },
    whatsapp_hourly: { status: 'ok', rows: [{ hour: 0, taps: 1 }, { hour: 1, taps: 2 }] },
    hourly: {
      status: 'ok',
      byDay: [
        { date: '2026-11-28', complete: true, rows: [{ hour: 0, events: 100, active_users: 20 }, { hour: 1, events: 50, active_users: 10 }] },
        { date: '2026-11-29', complete: false, rows: [{ hour: 0, events: 40, active_users: 30 }, { hour: 1, events: 10, active_users: 5 }] },
      ],
    },
    liveToday: { status: 'ok', activeUsers: 10, sessions: 12, totalEvents: 200, whatsappOpens: 1, whatsappUsers: 1 },
    secretBlock: { userEmail: 'a@b.es' },
  };

  it('summary: reads nev-api GET /admin/app-activity/interaction with the range and event, chart-ready series', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/app-activity/interaction`]: { success: true, data: v3 } });
    const { server } = setupAi(impl);
    const out = parse(await server.invoke('nevent_app_activity', { from: '2026-11-28', to: '2026-11-29', event_id: EVENT_ID })) as Json;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.searchParams.get('from')).toBe('2026-11-28');
    expect(calls[0]!.url.searchParams.get('to')).toBe('2026-11-29');
    expect(calls[0]!.url.searchParams.get('eventId')).toBe(EVENT_ID);
    expect(calls[0]!.url.origin).toBe(API);
    expect(out.summary).toMatchObject({ activeUsers: 500, agendaSaves: 300 });
    expect(out.daily_events).toEqual([{ date: '2026-11-28', events: 150, complete: true }, { date: '2026-11-29', events: 50, complete: false }]);
    expect(out.hourly_profile).toEqual([{ hour: 0, events: 140, peak_active_users: 30 }, { hour: 1, events: 60, peak_active_users: 10 }]);
    expect(out.push).toEqual({ status: 'error', error_code: 'BLOCK_QUERY_FAILED' });
    expect(out.coverage).toEqual({ missing_days: ['2026-11-29'], shard_metadata: 'verified' });
    expect(out.artists.rows[0]).toMatchObject({ artist_name: 'DJ X', net: 45 });
    expect(JSON.stringify(out)).not.toMatch(/secretBlock|a@b\.es|stages/);
  });

  it('defaults to the last 7 complete days; refuses a bad or too long range before any call', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/app-activity/interaction`]: { success: true, data: v3 } });
    const { server } = setupAi(impl);
    await server.invoke('nevent_app_activity', {});
    const from = calls[0]!.url.searchParams.get('from')!;
    const to = calls[0]!.url.searchParams.get('to')!;
    expect((Date.parse(to) - Date.parse(from)) / 86_400_000).toBe(6);
    expect(Date.parse(to)).toBeLessThan(Date.now());
    const before = calls.length;
    expect(errorOf(await server.invoke('nevent_app_activity', { from: '2026-01-01', to: '2026-03-01' })).code).toBe('range_too_large');
    expect(errorOf(await server.invoke('nevent_app_activity', { from: '2026-11-30', to: '2026-11-01' })).code).toBe('invalid_range');
    expect(errorOf(await server.invoke('nevent_app_activity', { from: '2099-01-01', to: '2099-01-02' })).code).toBe('future_date');
    expect(errorOf(await server.invoke('nevent_app_activity', { from: '2026-02-31', to: '2026-03-01' })).code).toBe('invalid_date');
    expect(errorOf(await server.invoke('nevent_app_activity', { view: 'realtime', from: '2026-11-01' })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(before);
  });

  it('realtime: oldest minute first; a 200 with status error is reported as unavailable', async () => {
    const ok = routedFetch({
      [`GET ${API}/admin/app-activity/realtime`]: { status: 'ok', contract: 'realtime-v1', asOf: '2026-12-04T10:00:00Z', activeUsers: 42, byMinute: [{ minutesAgo: 0, activeUsers: 42 }, { minutesAgo: 1, activeUsers: 40 }, { minutesAgo: 2, activeUsers: 38 }] },
    });
    const { server } = setupAi(ok.impl);
    const out = parse(await server.invoke('nevent_app_activity', { view: 'realtime' })) as Json;
    expect(out.active_users_now).toBe(42);
    expect(out.by_minute.map((m: Json) => m.minutes_ago)).toEqual([2, 1, 0]);

    const bad = routedFetch({ [`GET ${API}/admin/app-activity/realtime`]: { status: 'error', errorCode: 'REALTIME_UNAVAILABLE', asOf: 'x', contract: 'realtime-v1' } });
    const { server: s2 } = setupAi(bad.impl);
    const un = parse(await s2.invoke('nevent_app_activity', { view: 'realtime' })) as Json;
    expect(un.status).toBe('unavailable');
  });

  it('an organization without app analytics gets an explanation, and nothing is called on nev-data-api', async () => {
    const { impl, calls } = routedFetch({ [`GET ${API}/admin/app-activity/interaction`]: status(404, { success: false, message: 'Not Found' }) });
    const { server } = setupAi(impl);
    expect(errorOf(await server.invoke('nevent_app_activity', { from: '2026-11-28', to: '2026-11-29' })).code).toBe('no_app_analytics');
    expect(calls.every((c) => c.url.origin === API && c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.origin === DATA)).toBe(false);
  });
});

describe('nevent_export (WRITE)', () => {
  const FILE = 'https://s3.example.com/exports/t/2026/12/abc.xlsx?X-Amz-Signature=sig';
  const targets = {
    [`GET ${API}/events/${EVENT_ID}`]: { description: { name: 'Big Night' }, state: 'ACTIVE' },
    [`GET ${API}/segments/seg1`]: { id: 'seg1', name: 'VIP buyers' },
  };

  it('without confirmed nothing is exported: the preview names the target, says what the file holds and carries a token', async () => {
    const { impl, calls } = routedFetch(targets);
    const { server } = setupAi(impl);
    const result = await server.invoke('nevent_export', { kind: 'segment_members', segment_id: 'seg1' });
    const e = errorOf(result);
    expect(e.code).toBe('confirmation_required');
    expect(e.message).toMatch(/NOTHING WAS CHANGED/);
    expect(e.message).toMatch(/tax id/);
    expect(e.message).toContain('VIP buyers');
    expect(tokenOf(result)).toBeTruthy();
    expect(calls.map((c) => c.url.pathname)).toEqual(['/segments/seg1']);
  });

  it('confirmed=true without the token, or with a token for another target, creates nothing and answers a new preview', async () => {
    const routes = { ...targets, [`GET ${API}/events/other0000000000000000000a`]: { description: { name: 'Other' } } };
    const { impl, calls } = routedFetch({ ...routes, [`GET ${API}/export/event/${EVENT_ID}/attendants`]: { url: FILE } });
    const { server } = setupAi(impl);
    const noToken = await server.invoke('nevent_export', { kind: 'attendants', event_id: EVENT_ID, confirmed: true });
    expect(errorOf(noToken).code).toBe('confirmation_required');
    expect(errorOf(noToken).message).toMatch(/without a confirmation_token/);

    const previewOther = await server.invoke('nevent_export', { kind: 'attendants', event_id: 'other0000000000000000000a' });
    const foreignToken = tokenOf(previewOther)!;
    const reused = await server.invoke('nevent_export', { kind: 'attendants', event_id: EVENT_ID, confirmed: true, confirmation_token: foreignToken });
    expect(errorOf(reused).code).toBe('confirmation_required');
    expect(calls.some((c) => c.url.pathname.startsWith('/export/'))).toBe(false);
  });

  it('an unknown event or segment fails at the preview, before anyone is asked to agree', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupAi(impl);
    expect(errorOf(await server.invoke('nevent_export', { kind: 'sales', event_id: EVENT_ID })).type).toBe('not_found');
    expect(calls.some((c) => c.url.pathname.startsWith('/export/'))).toBe(false);
  });

  it.each([
    ['attendants', { event_id: EVENT_ID }, `/export/event/${EVENT_ID}/attendants`],
    ['sales', { event_id: EVENT_ID }, `/export/event/${EVENT_ID}/sales`],
    ['segment_members', { segment_id: 'seg1' }, '/export/segment/seg1/members'],
  ])('preview then confirmed %s: only the signed URL and its lifetime come back', async (kind, ids, path) => {
    const { impl, calls } = routedFetch({ ...targets, [`GET ${API}${path}`]: { url: FILE, rows: [{ email: 'a@b.es' }] } });
    const { server } = setupAi(impl);
    const out = parse(await confirmedCall(server, 'nevent_export', { kind, ...ids })) as Json;
    const exportCalls = calls.filter((c) => c.url.pathname.startsWith('/export/'));
    expect(exportCalls).toHaveLength(1);
    expect(exportCalls[0]!.method).toBe('GET');
    expect(exportCalls[0]!.url.pathname).toBe(path);
    expect(out.download_url).toBe(FILE);
    expect(out.expires_in_minutes).toBe(10);
    expect(JSON.stringify(out)).not.toMatch(/a@b\.es|"rows"/);
    // The link is handed to the user: the S3 host is never contacted.
    expect(calls.some((c) => c.url.host === 's3.example.com')).toBe(false);
  });

  it('refuses a missing or misplaced id before any call', async () => {
    const { impl, calls } = routedFetch({});
    const { server } = setupAi(impl);
    expect(errorOf(await server.invoke('nevent_export', { kind: 'attendants', confirmed: true })).code).toBe('event_id_required');
    expect(errorOf(await server.invoke('nevent_export', { kind: 'segment_members', confirmed: true })).code).toBe('segment_id_required');
    expect(errorOf(await server.invoke('nevent_export', { kind: 'segment_members', segment_id: 's', event_id: EVENT_ID, confirmed: true })).code).toBe('param_not_applicable');
    expect(errorOf(await server.invoke('nevent_export', { kind: 'sales', event_id: EVENT_ID, segment_id: 's', confirmed: true })).code).toBe('param_not_applicable');
    expect(calls).toHaveLength(0);
  });

  it('a timeout, a network failure or a 5xx of the export call is an UNKNOWN OUTCOME (not "failed"); a 4xx is a plain refusal', async () => {
    const exportPath = `GET ${API}/export/event/${EVENT_ID}/attendants`;
    for (const code of [500, 502, 504]) {
      const { impl } = routedFetch({ ...targets, [exportPath]: status(code, { message: 'gateway' }) });
      const { server } = setupAi(impl);
      const e = errorOf(await confirmedCall(server, 'nevent_export', { kind: 'attendants', event_id: EVENT_ID }));
      expect(e.code, String(code)).toBe('outcome_unknown');
      expect(e.message).toMatch(/UNKNOWN OUTCOME/);
      expect(e.message).toMatch(/the Nevent admin panel/);
      expect(e.message).toMatch(/do not retry blindly/);
    }

    const slow = vi.fn(async (input: string | URL) => {
      if (String(input).includes('/export/')) throw new Error('The operation was aborted due to timeout');
      return jsonResponse(targets[`GET ${API}${new URL(String(input)).pathname}` as keyof typeof targets]);
    });
    const { server: s2 } = setupAi(slow as never);
    expect(errorOf(await confirmedCall(s2, 'nevent_export', { kind: 'attendants', event_id: EVENT_ID })).code).toBe('outcome_unknown');

    const refused = routedFetch({ ...targets, [exportPath]: status(403, { message: 'forbidden' }) });
    const { server: s3 } = setupAi(refused.impl);
    const denied = errorOf(await confirmedCall(s3, 'nevent_export', { kind: 'attendants', event_id: EVENT_ID }));
    expect(denied.code).not.toBe('outcome_unknown');
  });

  it('a failure of the preview read (nothing was requested yet) is not called an unknown outcome', async () => {
    const slow = vi.fn(async () => {
      throw new Error('The operation was aborted due to timeout');
    });
    const { server } = setupAi(slow as never);
    expect(errorOf(await server.invoke('nevent_export', { kind: 'attendants', event_id: EVENT_ID })).code).not.toBe('outcome_unknown');
  });

  it('a token minted for attendants does not export sales of the same event', async () => {
    const { impl, calls } = routedFetch({ ...targets, [`GET ${API}/export/event/${EVENT_ID}/sales`]: { url: FILE } });
    const { server } = setupAi(impl);
    const token = tokenOf(await server.invoke('nevent_export', { kind: 'attendants', event_id: EVENT_ID }))!;
    const replayed = await server.invoke('nevent_export', { kind: 'sales', event_id: EVENT_ID, confirmed: true, confirmation_token: token });
    expect(errorOf(replayed).code).toBe('confirmation_required');
    expect(calls.some((c) => c.url.pathname.startsWith('/export/'))).toBe(false);
  });

  it('documented behaviour: the token is stateless, so replaying it after a success within its 10 minutes creates another file', async () => {
    const { impl, calls } = routedFetch({ ...targets, [`GET ${API}/export/event/${EVENT_ID}/attendants`]: { url: FILE } });
    const { server } = setupAi(impl);
    const token = tokenOf(await server.invoke('nevent_export', { kind: 'attendants', event_id: EVENT_ID }))!;
    const args = { kind: 'attendants', event_id: EVENT_ID, confirmed: true, confirmation_token: token };
    expect(parse(await server.invoke('nevent_export', args)).download_url).toBe(FILE);
    expect(parse(await server.invoke('nevent_export', args)).download_url).toBe(FILE);
    expect(calls.filter((c) => c.url.pathname.startsWith('/export/'))).toHaveLength(2);
  });

  it('the signed link never reaches the tool-call log params nor the pino logger', async () => {
    const stored: Record<string, unknown>[] = [];
    const store = { logToolCall: (d: Record<string, unknown>) => void stored.push(d), warmUp: async () => {}, close: async () => {} } as unknown as ToolCallLogger;
    const pino = ['info', 'warn', 'error', 'debug'].map((level) => vi.spyOn(logger, level as 'info').mockImplementation(() => undefined));
    const dataClient = new DataClient({ baseUrl: DATA, jwtToken: TEST_SESSION_JWT }, 'tenant-xyz');
    const server = makeMockServer();
    applyLoggingToServer(server as never, store, dataClient, 'u1', null);
    registerExportTool(server as never, dataClient, API);
    const { impl } = routedFetch({ ...targets, [`GET ${API}/export/event/${EVENT_ID}/attendants`]: { url: FILE } });
    vi.stubGlobal('fetch', impl);

    const out = parse(await confirmedCall(server, 'nevent_export', { kind: 'attendants', event_id: EVENT_ID })) as Json;
    expect(out.download_url).toBe(FILE);
    expect(stored.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored)).not.toMatch(/X-Amz-Signature|s3\.example\.com|abc\.xlsx/);
    expect(JSON.stringify(pino.flatMap((spy) => spy.mock.calls))).not.toMatch(/X-Amz-Signature|s3\.example\.com|abc\.xlsx/);
  });
});
