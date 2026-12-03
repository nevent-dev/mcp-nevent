/**
 * Allow-list projections of the channel tools (coverage phase 3): WhatsApp templates and pricing,
 * newsletters, sending setup, landing registrations, push and SMS previews.
 *
 * Every projection copies named fields only: a field nev-api adds later is not returned until it is
 * listed here, and nothing that identifies a contact (names, e-mails, phones, fiscal ids) is returned
 * unmasked.
 *
 * @module tools/channel-projections
 */

import { asRecord, asArray, pick, clip, capList } from './read-support.js';
import { maskPiiInString } from '../pii-mask.js';

// ---------------------------------------------------------------------------
// WhatsApp templates
// ---------------------------------------------------------------------------

const TEMPLATE_BODY_LIST_CLIP = 300;
const TEMPLATE_BODY_DETAIL_CLIP = 1100;
const TEMPLATE_BUTTONS_MAX = 10;
const TEMPLATE_CARDS_MAX = 10;

/** Buttons: kind, label and web address. The phone number of a call button is the business line, kept; payloads are not. */
function projectButton(raw: unknown): Record<string, unknown> {
  const button = asRecord(raw);
  return {
    type: button['type'],
    text: clip(button['text'], 40),
    ...(button['url'] !== undefined ? { url: clip(button['url'], 300) } : {}),
    ...(button['phoneNumber'] !== undefined ? { phoneNumber: button['phoneNumber'] } : {}),
  };
}

/** One WhatsApp template as listed: identity, state, quality and a clipped body. */
export function projectTemplateRow(raw: unknown): Record<string, unknown> {
  const out = pick(raw, [
    'id',
    'templateName',
    'language',
    'category',
    'status',
    'qualityScore',
    'templateType',
    'variables',
    'headerFormat',
    'rejectionReason',
    'hasPendingChanges',
    'pauseType',
    'approvedAt',
    'submittedAt',
    'createdAt',
    'updatedAt',
  ]);
  const body = asRecord(raw)['bodyText'];
  if (body !== undefined) out['bodyText'] = clip(body, TEMPLATE_BODY_LIST_CLIP);
  return out;
}

/** One WhatsApp template in full: the row plus the whole text, header, footer, buttons and carousel summary. */
export function projectTemplateDetail(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const out = projectTemplateRow(raw);
  out['bodyText'] = clip(record['bodyText'], TEMPLATE_BODY_DETAIL_CLIP);
  for (const key of ['headerText', 'footerText', 'pauseDescription', 'disableDate'] as const) {
    if (record[key] !== undefined) out[key] = clip(record[key], 300);
  }
  const examples = record['variableExamples'];
  if (examples !== null && typeof examples === 'object') {
    // Made-up values are expected, but a template written by someone else may carry a real name or phone.
    out['variableExamples'] = Object.fromEntries(
      Object.entries(examples as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? maskPiiInString(clip(v, 200) as string) : v])
    );
  }
  const buttons = asArray(record['buttons']);
  if (buttons.length > 0) out['buttons'] = buttons.slice(0, TEMPLATE_BUTTONS_MAX).map(projectButton);
  const carousel = asRecord(record['carousel']);
  const cards = asArray(carousel['cards']);
  if (cards.length > 0) {
    out['carousel'] = {
      cardCount: cards.length,
      bodyText: clip(carousel['bodyText'], 300),
      cards: cards.slice(0, TEMPLATE_CARDS_MAX).map((c) => ({ bodyText: clip(asRecord(c)['bodyText'], 200) })),
    };
  }
  return out;
}

const PRICING_POINTS_MAX = 200;

function numberOr0(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Pricing analytics: the data points (never the business phone number) with the totals worked out here
 * so the model does not have to add hundreds of rows. Cost is what Meta reports, in the account's billing currency.
 */
export function projectPricing(raw: unknown): Record<string, unknown> {
  const points = asArray(asRecord(raw)['dataPoints']);
  let totalVolume = 0;
  let totalCost = 0;
  const byCategory = new Map<string, { volume: number; cost: number }>();
  for (const p of points) {
    const point = asRecord(p);
    const volume = numberOr0(point['volume']);
    const cost = numberOr0(point['cost']);
    totalVolume += volume;
    totalCost += cost;
    const key = typeof point['pricingCategory'] === 'string' ? point['pricingCategory'] : 'UNSPECIFIED';
    const entry = byCategory.get(key) ?? { volume: 0, cost: 0 };
    entry.volume += volume;
    entry.cost += cost;
    byCategory.set(key, entry);
  }
  const capped = capList(points, PRICING_POINTS_MAX, (p) =>
    pick(p, ['start', 'end', 'country', 'tier', 'pricingType', 'pricingCategory', 'volume', 'cost'])
  );
  return {
    totals: {
      messages: totalVolume,
      cost: Math.round(totalCost * 10_000) / 10_000,
      by_category: Object.fromEntries(
        [...byCategory.entries()].map(([k, v]) => [k, { messages: v.volume, cost: Math.round(v.cost * 10_000) / 10_000 }])
      ),
    },
    data_points: capped.items,
    data_points_total: capped.total,
    ...(capped.truncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Newsletters
// ---------------------------------------------------------------------------

const NEWSLETTER_COUNTERS = [
  'totalSubscribers',
  'confirmedSubscribers',
  'pendingSubscribers',
  'unsubscribedCount',
  'totalViews',
  'uniqueViews',
  'totalSubmissions',
  'successfulSubmissions',
  'conversionRate',
  'lastViewedAt',
] as const;

/** A newsletter with its counters (figures as Nevent last computed them). Never the subscribers. */
export function projectNewsletter(raw: unknown, detail: boolean): Record<string, unknown> {
  const record = asRecord(raw);
  const out = pick(raw, ['id', 'name', 'active', ...NEWSLETTER_COUNTERS, 'createdAt', 'updatedAt']);
  if (record['description'] !== undefined) out['description'] = clip(record['description'], detail ? 500 : 160);
  if (detail) {
    out['labels'] = asArray(record['labels']).slice(0, 20);
    out['fieldCount'] = asArray(record['fieldOrder']).length;
  }
  return out;
}

const DAILY_POINTS_MAX = 400;

/** Daily sign-ups: `{ date, count }` rows and their sum. */
export function projectDailySignups(raw: unknown): Record<string, unknown> {
  const rows = asArray(asRecord(raw)['data']);
  const total = rows.reduce<number>((sum, r) => sum + numberOr0(asRecord(r)['count']), 0);
  const capped = capList(rows, DAILY_POINTS_MAX, (r) => pick(r, ['date', 'count']));
  return { total_signups: total, points: capped.items, points_total: capped.total, ...(capped.truncated ? { truncated: true } : {}) };
}

const TRAFFIC_POINTS_MAX = 120;

const TRAFFIC_SERIES = { day: 'dailyMetrics', week: 'weeklyMetrics', month: 'monthlyMetrics' } as const;

/** Traffic and conversion over time: the totals and the series for one granularity. */
export function projectTraffic(raw: unknown, granularity: keyof typeof TRAFFIC_SERIES): Record<string, unknown> {
  const record = asRecord(raw);
  const capped = capList(asArray(record[TRAFFIC_SERIES[granularity]]), TRAFFIC_POINTS_MAX, (p) =>
    pick(p, ['period', 'views', 'uniqueViews', 'submissions', 'successfulSubmissions', 'conversionRate'])
  );
  return {
    totals: pick(raw, ['totalViews', 'uniqueViews', 'totalSubmissions', 'successfulSubmissions', 'conversionRate', 'lastViewedAt']),
    granularity,
    points: capped.items,
    points_total: capped.total,
    ...(capped.truncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Sending setup (sender identities and sending domains)
// ---------------------------------------------------------------------------

function projectRevision(raw: unknown): Record<string, unknown> | undefined {
  if (raw === null || raw === undefined) return undefined;
  return pick(raw, ['revision', 'displayName', 'fromEmail', 'replyTo', 'activatedAt', 'createdAt', 'needsTest']);
}

/** A sender identity: who the e-mails are sent as, its state and warnings. */
export function projectSenderIdentity(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const out = pick(raw, ['id', 'sendingDomainId', 'purpose', 'origin', 'state', 'defaultSender', 'updatedAt', 'retiredAt']);
  const active = projectRevision(record['active']);
  if (active) out['active'] = active;
  const draft = projectRevision(record['draft']);
  if (draft) {
    const draftWarnings = asArray(asRecord(record['draft'])['warnings']).slice(0, 10);
    out['draft'] = { ...draft, ...(draftWarnings.length > 0 ? { warnings: draftWarnings } : {}) };
  }
  const warnings = asArray(record['warnings']).slice(0, 10);
  if (warnings.length > 0) out['warnings'] = warnings;
  return out;
}

const DNS_RECORDS_MAX = 20;

/** A sending domain: verification state and blockers; DNS records only when `detail`. */
export function projectSendingDomain(raw: unknown, detail: boolean): Record<string, unknown> {
  const record = asRecord(raw);
  const out = pick(raw, ['id', 'domain', 'domainDisplay', 'ownerType', 'owned', 'state', 'retireAfter', 'purposes', 'authBlockers', 'nextCheckAt']);
  const provisioning = pick(record['provisioning'], ['state', 'step', 'lastErrorCode', 'updatedAt']);
  if (Object.keys(provisioning).length > 0) out['provisioning'] = provisioning;
  const ses = pick(record['ses'], ['exists', 'verifiedForSending', 'verificationStatus', 'errorType', 'observedAt']);
  if (Object.keys(ses).length > 0) out['ses'] = ses;
  // DKIM tokens are the DNS values the user must publish: they appear in the DNS records of the detail view, not here.
  const dkim = pick(record['dkim'], ['state', 'sesStatus', 'signingEnabled', 'stateSince']);
  if (Object.keys(dkim).length > 0) out['dkim'] = dkim;
  const mailFrom = pick(record['mailFrom'], ['domain', 'state', 'sesStatus', 'mxFailurePolicy', 'behaviorOnMxFailure']);
  if (Object.keys(mailFrom).length > 0) out['mailFrom'] = mailFrom;
  const association = pick(record['association'], ['state', 'lastErrorCode']);
  if (Object.keys(association).length > 0) out['association'] = association;
  const lastCheck = pick(record['lastCheck'], ['result', 'trigger', 'finishedAt']);
  if (Object.keys(lastCheck).length > 0) out['lastCheck'] = lastCheck;
  const checkError = pick(record['checkError'], ['code', 'at', 'consecutive']);
  if (Object.keys(checkError).length > 0) out['checkError'] = checkError;
  if (detail) {
    const dns = asRecord(record['dns']);
    const records = capList(asArray(dns['records']), DNS_RECORDS_MAX, (r) => {
      const dnsRecord = pick(r, ['name', 'type', 'expected', 'status', 'code']);
      if (typeof dnsRecord['expected'] === 'string') dnsRecord['expected'] = clip(dnsRecord['expected'], 400);
      return dnsRecord;
    });
    out['dns'] = {
      observedAt: dns['observedAt'],
      wildcardDetected: dns['wildcardDetected'],
      records: records.items,
      ...(records.truncated ? { records_total: records.total, truncated: true } : {}),
    };
  }
  return out;
}

const SENDER_OPTIONS_MAX = 50;
const BLOCKERS_MAX = 10;

/** One blocker or warning of a sender evaluation: what, who must act, in plain words. Operator-only entries are left out. */
function projectBlocker(raw: unknown): Record<string, unknown> | undefined {
  const blocker = asRecord(raw);
  if (blocker['audience'] === 'OPERATOR') return undefined;
  return { ...pick(blocker, ['type', 'code', 'owner']), ...(blocker['detail'] !== undefined ? { detail: clip(blocker['detail'], 300) } : {}) };
}

function projectBlockers(raw: unknown): Record<string, unknown>[] {
  return asArray(raw)
    .map(projectBlocker)
    .filter((b): b is Record<string, unknown> => b !== undefined)
    .slice(0, BLOCKERS_MAX);
}

/** The senders a campaign can be sent with, and what blocks each one. */
export function projectCampaignSenderOptions(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const senders = capList(asArray(record['senders']), SENDER_OPTIONS_MAX, (s) => {
    const option = asRecord(s);
    const evaluation = asRecord(option['evaluation']);
    return {
      ...pick(option, ['identityId', 'state', 'default', 'selectable', 'revision', 'displayName', 'fromEmail', 'replyTo', 'sendingDomainId', 'domain']),
      ...(Object.keys(evaluation).length > 0
        ? { evaluation: { purpose: evaluation['purpose'], gates: evaluation['gates'], blockers: projectBlockers(evaluation['blockers']), warnings: projectBlockers(evaluation['warnings']) } }
        : {}),
    };
  });
  return {
    ...pick(raw, ['enabled', 'resolution', 'defaultIdentityId']),
    senders: senders.items,
    ...(senders.truncated ? { senders_total: senders.total, truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Landing registrations
// ---------------------------------------------------------------------------

/** `ana.garcia@example.com` -> `a***@example.com`. */
export function maskEmailAddress(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '[email]';
  return `${email[0]}***${email.slice(at)}`;
}

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/**
 * Masks every e-mail address found in any string of `value` (`a***@domain`, the domain stays), at any depth:
 * `fromEmail`, `replyTo`, `Name <a@b.com>` and addresses quoted in warnings or blocker details.
 * Idempotent; returns a copy.
 */
export function maskEmailsDeep<T>(value: T): T {
  if (typeof value === 'string') return value.replace(EMAIL_PATTERN, (m) => maskEmailAddress(m)) as T;
  if (Array.isArray(value)) return value.map((v) => maskEmailsDeep(v)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskEmailsDeep(v)])) as T;
  }
  return value;
}

/** `Ana María` -> `A.`; empty or non-text -> undefined. */
export function nameInitials(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const initials = value
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .map((part) => `${[...part][0]!.toUpperCase()}.`)
    .join(' ');
  return initials === '' ? undefined : initials;
}

const REGISTRATION_ATTENDEES_MAX = 10;

/**
 * A landing registration (a purchase waiting for approval) with its personal data masked: the e-mail as
 * `a***@domain`, the name as initials. Phones, fiscal ids, birth dates, addresses, extra form answers
 * and payment data are never returned.
 */
export function projectRegistration(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const tickets = asArray(record['tickets']);
  const attendees = capList(tickets, REGISTRATION_ATTENDEES_MAX, (t) => {
    const ticket = asRecord(t);
    const email = ticket['ownerEmail'];
    return {
      ticketTypeId: ticket['ticketTypeId'],
      ...(nameInitials(ticket['ownerName']) !== undefined ? { name: nameInitials(ticket['ownerName']) } : {}),
      ...(typeof email === 'string' ? { email: maskEmailAddress(email) } : {}),
    };
  });
  return {
    purchase_id: record['id'],
    ...pick(raw, ['eventId', 'eventName', 'state', 'purchasedAt', 'modifiedAt']),
    ticket_count: tickets.length,
    attendees: attendees.items,
    ...(attendees.truncated ? { attendees_truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Push and SMS previews
// ---------------------------------------------------------------------------

/** `GET /campaigns/push-broadcasts/audience-preview`. */
export function projectPushPreview(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    audience_size: record['candidateUsers'],
    app: record['appIdentifier'],
    counted_at: record['asOf'],
    from_cache: record['stale'],
    blockers: asArray(record['blockers']).filter((b): b is string => typeof b === 'string').slice(0, 10),
    last_broadcast_at: record['lastBroadcastAt'] ?? null,
  };
}

/** `GET /campaigns/{id}/sms/resend-preview`. */
export function projectSmsResendPreview(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  return {
    failed: record['failedCount'],
    stuck_queued: record['stuckQueuedCount'],
  };
}
