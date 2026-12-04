/**
 * Allow-list projections of the AI and advanced analytics tools (coverage phase 4).
 *
 * Every projection copies named fields only: a field nev-api adds later is not returned until it is
 * listed here (including the rows of the monthly report, which nev-api builds from untyped maps: only the
 * keys named in the `*_KEYS` lists come through, scalars only, strings clipped and with e-mails / phones masked). Series are returned as arrays of small objects (`{ date, value }`, `{ hour, ... }`) so a
 * client can chart them directly.
 *
 * @module tools/ai-projections
 */

import { asRecord, asArray, pick, clip } from './read-support.js';
import { maskPiiInString } from '../pii-mask.js';

/** `value` as a finite number, or `undefined`. Accepts numeric strings such as "21.30%". */
export function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    // A decimal comma ('21,30%') is read as a point.
    const parsed = Number.parseFloat(value.replace(/%/g, '').replace(/,/g, '.').trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Round to 2 decimals (rates come back with float noise). */
function r2(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.round(value * 100) / 100;
}

/** Drop `undefined` entries so absent fields do not appear as `null`-less holes. */
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
  return out;
}

/** Scalar members of `raw` named in `keys` (numbers, booleans, strings clipped and with e-mails / phones masked). */
export function pickScalars(raw: unknown, keys: readonly string[], stringMax = 160): Record<string, unknown> {
  const record = asRecord(raw);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = maskPiiInString(String(clip(value, stringMax)));
  }
  return out;
}

/** Free text clipped and with e-mails / phones masked; `undefined` when it is not a string. */
function maskedText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? maskPiiInString(String(clip(value, max))) : undefined;
}

/** A list of loose maps cut to `max` rows and to the named scalar `keys`, with the real total. */
export function pickRows(raw: unknown, keys: readonly string[], max: number, stringMax = 160): { rows: Record<string, unknown>[]; total: number; truncated?: true } {
  const list = asArray(raw);
  return {
    rows: list.slice(0, max).map((row) => pickScalars(row, keys, stringMax)),
    total: list.length,
    ...(list.length > max ? { truncated: true as const } : {}),
  };
}

/** Month-over-month and benchmark maps: `{ metric: { current, previous, delta, deltaPercent, trend | actual, benchmark, status } }` → one row per metric. */
function metricComparisons(raw: unknown, valueKeys: readonly string[]): Record<string, unknown>[] {
  const map = asRecord(raw);
  const order = ['openRate', 'ctr', 'cto', 'bounceRate', 'complaintRate', 'campaignsSent', 'totalDeliveries'];
  return order
    .filter((metric) => map[metric] !== undefined)
    .map((metric) => ({ metric, ...pickScalars(map[metric], valueKeys, 40) }));
}

const RANKING_KEYS = ['campaign_id', 'campaign_name', 'channel', 'sent_at', 'avg_engagement_score', 'total_deliveries', 'total_opens', 'unique_opens', 'total_clicks', 'unique_clicks', 'total_bounces', 'total_complaints', 'revenue', 'purchases'] as const;
const ROI_KEYS = ['campaign_id', 'campaign_name', 'cost', 'total_cost', 'revenue', 'total_revenue', 'attributed_revenue', 'roi', 'roi_percent', 'purchases'] as const;
const SEGMENT_KEYS = ['segment_name', 'campaigns_using', 'avg_open_rate'] as const;
const PROBLEM_KEYS = ['id', 'severity', 'title', 'description', 'estimatedImpact', 'recommendation'] as const;
const TENANT_STATE_KEYS = ['whatsappEnabled', 'smsEnabled', 'pushEnabled', 'cashlessConnected', 'metaAdsConnected', 'formsActive', 'segmentsCount', 'campaignsSentLastQuarter', 'usesSegmentation', 'avgBounceRate', 'repeatBuyersCount', 'spfConfigured', 'dkimConfigured'] as const;

// ---------------------------------------------------------------------------
// Churn risk
// ---------------------------------------------------------------------------

/** One stored churn prediction as listed (only for sessions allowed to see contact ids). */
export function projectChurnUser(raw: unknown): Record<string, unknown> {
  const p = asRecord(raw);
  return compact({
    user_id: p['userId'],
    risk_level: p['riskLevel'],
    risk_score: r2(num(p['riskScore'])),
    predicted_at: p['predictedAt'],
    valid_until: p['validUntil'],
    factors: asArray(p['factors']).slice(0, 6).map((f) => {
      const fr = asRecord(f);
      return compact({ name: fr['name'], weight: r2(num(fr['weight'])), value: r2(num(fr['value'])), description: clip(fr['description'], 160) });
    }),
  });
}

/**
 * Aggregates of a churn list: how many contacts per risk level, how often each factor appears, and the
 * risk score in buckets of 0.1. No contact id is in the result.
 */
export function summarizeChurn(list: unknown[]): Record<string, unknown> {
  const byLevel = new Map<string, number>();
  const byFactor = new Map<string, number>();
  const buckets = new Array<number>(10).fill(0);
  for (const item of list) {
    const p = asRecord(item);
    const level = typeof p['riskLevel'] === 'string' ? p['riskLevel'] : 'UNKNOWN';
    byLevel.set(level, (byLevel.get(level) ?? 0) + 1);
    for (const f of asArray(p['factors'])) {
      const name = asRecord(f)['name'];
      if (typeof name === 'string') byFactor.set(name, (byFactor.get(name) ?? 0) + 1);
    }
    const score = num(p['riskScore']);
    if (score !== undefined) buckets[Math.min(9, Math.max(0, Math.floor(score * 10)))]!++;
  }
  return {
    by_risk_level: ['CRITICAL', 'HIGH'].filter((l) => byLevel.has(l)).map((l) => ({ risk_level: l, contacts: byLevel.get(l) })),
    factor_frequency: [...byFactor.entries()].sort((a, b) => b[1] - a[1]).map(([factor, contacts]) => ({ factor, contacts })),
    risk_score_distribution: buckets.map((contacts, i) => ({ from: i / 10, to: (i + 1) / 10, contacts })),
  };
}

// ---------------------------------------------------------------------------
// Send time
// ---------------------------------------------------------------------------

/** `SendTimeRecommendation`; `confidence` 0 means nev-api had no campaigns and answered its built-in default. */
export function projectSendTime(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const confidence = num(r['confidence']);
  const rate = num(r['historicalOpenRate']);
  return compact({
    day_of_week: r['dayOfWeek'],
    hour: r['hour'],
    timezone: r['timezone'],
    confidence,
    historical_open_rate_pct: rate === undefined ? undefined : r2(rate * 100),
    based_on_data: confidence === undefined ? undefined : confidence > 0,
    reason: clip(r['reason'], 300),
  });
}

const WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

/** `{ byHour: {0..23: ratio}, byDay: {MONDAY..: ratio} }` → two chart series in percent. */
export function projectSendTimeBreakdown(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const byHour = asRecord(r['byHour']);
  const byDay = asRecord(r['byDay']);
  const pct = (v: unknown): number | undefined => {
    const n = num(v);
    return n === undefined ? undefined : r2(n * 100);
  };
  return {
    by_hour: Object.keys(byHour)
      .map((h) => ({ hour: Number(h), open_rate_pct: pct(byHour[h]) }))
      .filter((p) => Number.isInteger(p.hour) && p.open_rate_pct !== undefined)
      .sort((a, b) => a.hour - b.hour),
    by_day: WEEKDAYS.filter((d) => byDay[d] !== undefined).map((d) => ({ day_of_week: d, open_rate_pct: pct(byDay[d]) })),
  };
}

// ---------------------------------------------------------------------------
// Campaign benchmark and pulse
// ---------------------------------------------------------------------------

/** The benchmark map answers formatted strings ("21.30%"); return numbers. */
export function projectBenchmark(raw: unknown): Record<string, unknown> {
  const b = asRecord(raw);
  const avg = {
    open_rate_pct: num(b['avgOpenRate']),
    click_rate_pct: num(b['avgClickRate']),
    bounce_rate_pct: num(b['avgBounceRate']),
    click_to_open_rate_pct: num(b['avgClickToOpenRate']),
  };
  if (num(b['campaignCount']) === 0) {
    return { period: b['period'], campaigns_in_period: 0, note: 'No campaigns were sent in the last 90 days, so there is no average to show (the zeros nev-api returns are not rates).' };
  }
  return compact({
    period: b['period'],
    campaigns_in_period: b['campaignCount'],
    average: compact(avg),
    // Chart-ready: one bar per metric.
    series: Object.entries(avg).filter(([, v]) => v !== undefined).map(([metric, value]) => ({ metric, value })),
  });
}

const METRIC_COUNTS = [
  'totalRecipients', 'totalSent', 'totalDelivered', 'totalBounces', 'totalComplaints',
  'totalOpens', 'uniqueOpens', 'totalClicks', 'uniqueClicks', 'unsubscribes', 'carts', 'purchases',
] as const;

/** One campaign against the organization's average and the platform median. */
export function projectPulse(raw: unknown): Record<string, unknown> {
  const p = asRecord(raw);
  const m = asRecord(p['metrics']);
  const b = asRecord(p['benchmark']);
  const x = asRecord(p['platformBenchmark']);
  const ins = asRecord(p['insights']);
  const rates = {
    open_rate_pct: r2(num(m['openRate'])),
    click_rate_pct: r2(num(m['clickRate'])),
    click_to_open_rate_pct: r2(num(m['clickToOpenRate'])),
    bounce_rate_pct: r2(num(m['bounceRate'])),
    unsubscribe_rate_pct: r2(num(m['unsubscribeRate'])),
  };
  const counts: Record<string, unknown> = {};
  for (const key of METRIC_COUNTS) if (m[key] !== undefined) counts[key] = m[key];
  const own = (k: keyof typeof rates) => rates[k];
  const comparison = [
    { metric: 'open_rate_pct', campaign: own('open_rate_pct'), organization_average: r2(num(b['avgOpenRate'])), platform_median: r2(num(x['platformMedianOpenRate'])), versus_organization: b['openRateComparison'], percentile: b['openRatePercentile'] },
    { metric: 'click_rate_pct', campaign: own('click_rate_pct'), organization_average: r2(num(b['avgClickRate'])), platform_median: r2(num(x['platformMedianClickRate'])), versus_organization: b['clickRateComparison'], percentile: b['clickRatePercentile'] },
    { metric: 'bounce_rate_pct', campaign: own('bounce_rate_pct'), organization_average: r2(num(b['avgBounceRate'])), versus_organization: b['bounceRateComparison'] },
    { metric: 'click_to_open_rate_pct', campaign: own('click_to_open_rate_pct'), organization_average: r2(num(b['avgClickToOpenRate'])), versus_organization: b['clickToOpenComparison'] },
  ].map(compact);
  return compact({
    campaign: compact({
      id: p['campaignId'],
      name: clip(p['campaignName'], 160),
      subject: clip(p['campaignSubject'], 200),
      sent_at: p['sentAt'],
      total_recipients: p['totalRecipients'],
    }),
    health: compact({ score: p['healthScore'], level: p['healthLevel'], summary: clip(p['executiveSummary'], 800) }),
    counts,
    rates: compact(rates),
    comparison,
    platform_position: compact({ open_rate: x['openRatePosition'], click_rate: x['clickRatePosition'] }),
    benchmark_campaigns_compared: b['totalCampaignsCompared'],
    anomalies: asArray(p['anomalies']).slice(0, 10).map(projectAnomaly),
    insights: ins['insights'] === undefined && ins['recommendations'] === undefined
      ? undefined
      : compact({
          analyzed_at: ins['analyzedAt'],
          summary: clip(ins['performanceSummary'], 600),
          insights: asArray(ins['insights']).slice(0, 6).map((s) => clip(s, 300)),
          recommendations: asArray(ins['recommendations']).slice(0, 6).map((s) => clip(s, 300)),
        }),
    generated_at: p['generatedAt'],
  });
}

// ---------------------------------------------------------------------------
// Anomalies
// ---------------------------------------------------------------------------

/** `CampaignAnomaly` → the fields worth reading. */
export function projectAnomaly(raw: unknown): Record<string, unknown> {
  const a = asRecord(raw);
  return compact({
    id: a['id'],
    campaign_id: a['campaignId'],
    campaign_name: clip(a['campaignName'], 160),
    detected_at: a['detectedAt'],
    type: a['anomalyType'],
    metric: a['metric'],
    severity: a['severity'],
    expected_value: r2(num(a['expectedValue'])),
    actual_value: r2(num(a['actualValue'])),
    deviation_percent: r2(num(a['deviationPercent'])),
    z_score: r2(num(a['zScore'])),
    description: clip(a['description'], 300),
    resolved: a['resolved'],
    resolved_at: a['resolvedAt'],
  });
}

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

/** `{ total, bySeverity: {CRITICAL: n, ...} }` → counts as an array to chart. */
export function projectAnomalyStats(raw: unknown): Record<string, unknown> {
  const s = asRecord(raw);
  const by = asRecord(s['bySeverity']);
  return {
    total: s['total'],
    by_severity: SEVERITIES.filter((sev) => by[sev] !== undefined).map((sev) => ({ severity: sev, count: by[sev] })),
  };
}

// ---------------------------------------------------------------------------
// Template versions and analyses
// ---------------------------------------------------------------------------

/** A saved template version without its HTML / MJML bodies; the hash is shortened. */
export function projectTemplateVersion(raw: unknown): Record<string, unknown> {
  const v = asRecord(raw);
  const hash = typeof v['contentHash'] === 'string' ? v['contentHash'].slice(0, 12) : undefined;
  return compact({
    id: v['id'],
    created_at: v['createdAt'],
    created_by: v['createdBy'],
    format: v['format'],
    revision: v['templateContentRevision'],
    first_used_by_campaign_id: v['firstPinnedByCampaignId'],
    content_hash: hash,
  });
}

/** A stored analysis: scores, summary and the top actions (no MJML evidence, no before / after snippets). */
export function projectTemplateAnalysis(raw: unknown, withActions: boolean): Record<string, unknown> {
  const a = asRecord(raw);
  const result = asRecord(a['result']);
  const score = asRecord(result['scorecard']);
  const compliance = asRecord(result['compliance']);
  const out: Record<string, unknown> = compact({
    id: a['id'],
    analysis_version: a['analysisVersion'],
    created_at: a['createdAt'],
    objective: result['objective'],
    scores: compact({
      overall: num(score['overallScore']),
      responsive: num(score['responsiveScore']),
      accessibility: num(score['accessibilityScore']),
      brand_compliance: num(score['brandComplianceScore']),
      cta_effectiveness: num(score['ctaEffectivenessScore']),
      deliverability: num(score['deliverabilityScore']),
    }),
    summary: clip(score['summary'], 500),
    compliance: compact({ passed: compliance['passCount'], failed: compliance['failCount'], total: compliance['totalChecks'] }),
    ai_model: result['aiModel'],
  });
  if (withActions) {
    out['actions'] = asArray(result['actions']).slice(0, 8).map((x) => {
      const ar = asRecord(x);
      return compact({
        title: clip(ar['title'], 160),
        priority: ar['priority'],
        effort: ar['effort'],
        type: ar['type'],
        why_it_matters: clip(ar['whyItMatters'], 300),
        what_to_change: clip(ar['whatToChange'], 300),
      });
    });
    out['failed_checks'] = asArray(compliance['checks'])
      .filter((c) => asRecord(c)['passed'] === false)
      .slice(0, 10)
      .map((c) => clip(asRecord(c)['title'], 120));
    out['issues'] = asArray(score['issues']).slice(0, 8).map((s) => clip(s, 200));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Monthly report
// ---------------------------------------------------------------------------

const LIST_ROWS = 15;

/** The monthly report without the per-purchase attribution lines. Loose maps are cut to their scalar members. */
export function projectMonthlyReport(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const partial = r['status'] === 'PARTIAL';
  const c = asRecord(r['computed']);
  const n = asRecord(r['narrative']);
  const t = asRecord(r['tenantState']);
  const amounts = asRecord(c['amounts']);
  return compact({
    year: r['year'],
    month: r['month'],
    status: r['status'],
    has_pdf: r['hasPdf'],
    time_zone: asRecord(r['regional'])['timeZone'],
    totals: compact({
      revenue_cents: c['totalRevenueCents'],
      campaigns_sent: c['campaignsSent'],
      purchases_influenced: c['purchasesInfluenced'],
      roi_percent: c['roiPercent'],
      health_level: c['healthLevel'],
      health_score: c['healthScore'],
      domain_health_score: c['domainHealthScore'],
    }),
    rates: compact({
      open_rate: c['openRate'],
      click_through_rate: c['clickThroughRate'],
      click_to_open_rate: c['clickToOpenRate'],
      bounce_rate: c['bounceRate'],
      complaint_rate: c['complaintRate'],
    }),
    currency: compact({ currency: amounts['currency'], converted: amounts['converted'], requested: amounts['requestedCurrency'] }),
    flags: compact({ partial_month: c['isPartialMonth'], attribution_incomplete: c['isAttributionIncomplete'], first_month: c['isFirstMonth'] }),
    versus_last_month: metricComparisons(c['vsLastMonth'], ['current', 'previous', 'delta', 'deltaPercent', 'trend']),
    versus_benchmarks: metricComparisons(c['vsBenchmarks'], ['actual', 'benchmark', 'status']),
    campaign_ranking: pickRows(c['campaignRanking'], RANKING_KEYS, LIST_ROWS),
    roi_by_campaign: pickRows(c['roiByCampaign'], ROI_KEYS, LIST_ROWS),
    segment_analysis: pickRows(c['segmentAnalysis'], SEGMENT_KEYS, LIST_ROWS),
    detected_problems: pickRows(c['detectedProblems'], PROBLEM_KEYS, 10, 300),
    // A PARTIAL report has no usable written part: the figures are returned, the narrative is not.
    ...(partial
      ? { note: 'The report is partial: the figures above are available but the written summary and recommendations could not be generated. Do not retry; the user can check the panel.' }
      : {
          narrative: compact({
            executive_summary: maskedText(n['blockAExecutiveSummary'], 1200),
            ranking_analysis: maskedText(n['blockBRankingAnalysis'], 1200),
            problems: maskedText(n['blockEProblemsNarrative'], 1200),
            recommendations: asArray(n['blockFRecommendations']).slice(0, 6).map((x) => pickScalars(x, ['title', 'explanation', 'expectedResult', 'priority'], 400)),
            objectives: asArray(n['blockFObjectives']).slice(0, 6).map((x) => pickScalars(x, ['description', 'currentValue', 'targetValue'], 400)),
          }),
        }),
    setup: pickScalars(t, TENANT_STATE_KEYS, 40),
  });
}

// ---------------------------------------------------------------------------
// App activity
// ---------------------------------------------------------------------------

/** A block that failed upstream keeps its error code, so the user sees what is missing. */
function blockOr(raw: unknown, build: (block: Record<string, unknown>) => Record<string, unknown>): unknown {
  const block = asRecord(raw);
  if (Object.keys(block).length === 0) return undefined;
  if (block['status'] === 'error') return { status: 'error', error_code: block['errorCode'] };
  return build(block);
}

const rowsOf = (block: Record<string, unknown>): unknown[] => asArray(block['rows']);

/**
 * The app activity answer of nev-api (contract v3) reduced to numbers: no user is identified in it.
 * Hourly activity is returned as a profile (all days added up) and a series of events per day.
 */
export function projectAppActivity(raw: unknown): Record<string, unknown> {
  const d = asRecord(raw);
  const hourly = asRecord(d['hourly']);
  const profile = new Map<number, { events: number; peak_active_users: number }>();
  const daily: Record<string, unknown>[] = [];
  for (const day of asArray(hourly['byDay'])) {
    const dr = asRecord(day);
    let events = 0;
    for (const row of asArray(dr['rows'])) {
      const rr = asRecord(row);
      const hour = num(rr['hour']);
      if (hour === undefined) continue;
      const e = num(rr['events']) ?? 0;
      events += e;
      const cur = profile.get(hour) ?? { events: 0, peak_active_users: 0 };
      cur.events += e;
      cur.peak_active_users = Math.max(cur.peak_active_users, num(rr['active_users']) ?? 0);
      profile.set(hour, cur);
    }
    daily.push({ date: dr['date'], events, complete: dr['complete'] });
  }
  const coverage = asRecord(d['coverage']);
  return compact({
    window: pick(d['window'], ['from', 'to', 'offsetHours', 'operationalTimeZone']),
    time_zone: d['timeZone'],
    coverage: compact({ missing_days: asArray(coverage['missingDays']).slice(0, 31), shard_metadata: coverage['shardMetadata'] }),
    summary: blockOr(d['summary'], (b) => pick(b, ['activeUsers', 'sessions', 'logins', 'totalEvents', 'agendaSaves'])),
    adoption: blockOr(d['adoption'], (b) => pick(b, ['appUsers', 'crmMatchedUsers', 'matchRate', 'sessions', 'logins'])),
    platforms: blockOr(d['platforms'], (b) => ({ rows: rowsOf(b).slice(0, 10).map((x) => pick(x, ['platform', 'users', 'events'])) })),
    push: blockOr(d['push_device'], (b) => pick(b, ['received', 'opened', 'tapped'])),
    daily_events: daily.length > 0 ? daily : undefined,
    hourly_profile: profile.size > 0
      ? [...profile.entries()].sort((a, b) => a[0] - b[0]).map(([hour, v]) => ({ hour, ...v }))
      : undefined,
    whatsapp_taps_by_hour: blockOr(d['whatsapp_hourly'], (b) => ({ rows: rowsOf(b).slice(0, 24).map((x) => pick(x, ['hour', 'taps'])) })),
    sponsors: blockOr(d['sponsors'], (b) => ({ rows: rowsOf(b).slice(0, 10).map((x) => pick(x, ['sponsor_id', 'display_name', 'impressions', 'reach', 'dwell_ms', 'dwell_users'])) })),
    artists: blockOr(d['artists'], (b) => ({ rows: rowsOf(b).slice(0, 15).map((x) => pick(x, ['artist_id', 'artist_name', 'adds', 'removes', 'net', 'savers', 'opens', 'open_users'])) })),
    previews: blockOr(d['previews'], (b) => pick(b, ['plays', 'users'])),
    cashless: blockOr(d['cashless'], (b) => pick(b, ['views', 'viewers', 'unlinked_views', 'unlinked_viewers', 'recharge_clicks', 'recharge_users'])),
    cashless_payments: blockOr(d['casfid'], (b) => pick(b, ['currency', 'topup_count', 'topup_cents', 'debit_count', 'debit_cents'])),
    map_points: blockOr(d['map_pois'], (b) => ({ rows: rowsOf(b).slice(0, 15).map((x) => pick(x, ['item_id', 'name', 'classification', 'taps'])) })),
    today_so_far: blockOr(d['liveToday'], (b) => pick(b, ['activeUsers', 'sessions', 'totalEvents', 'whatsappOpens', 'whatsappUsers'])),
    comparison: blockOr(d['comparison'], (b) => pick(b, ['mode', 'sameCutUntil', 'activeUsers', 'sessions', 'logins', 'totalEvents', 'agendaSaves', 'whatsappClicks'])),
  });
}

/** Realtime pulse: `byMinute` newest first → oldest first, for a line chart. */
export function projectRealtime(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  if (r['status'] === 'error') {
    return { status: 'unavailable', error_code: r['errorCode'], as_of: r['asOf'] };
  }
  const minutes = asArray(r['byMinute'])
    .map((m) => ({ minutes_ago: num(asRecord(m)['minutesAgo']), active_users: num(asRecord(m)['activeUsers']) }))
    .filter((m) => m.minutes_ago !== undefined && m.active_users !== undefined)
    .sort((a, b) => (b.minutes_ago as number) - (a.minutes_ago as number));
  return compact({ status: r['status'], as_of: r['asOf'], active_users_now: r['activeUsers'], by_minute: minutes });
}
