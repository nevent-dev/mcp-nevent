/**
 * Event actions (coverage phase 2).
 *
 *  1. nevent_event_lifecycle                — clone / publish / hide / unhide / pause or resume sales
 *  2. nevent_update_event_assistant_content — minimum age, access rules and FAQs of the support assistant
 *  3. nevent_create_coupons                 — one coupon, or up to 100 with generated codes
 *  4. nevent_invite_attendees               — complimentary tickets, optionally e-mailed
 *  5. nevent_ticket_support                 — resend a ticket e-mail, or move a ticket to another person
 *
 * ## Endpoints (nev-api, verified on origin/development)
 *
 * | tool / action             | endpoint                                      | role check                         |
 * |---------------------------|-----------------------------------------------|------------------------------------|
 * | lifecycle clone           | POST /events/{id}/clone                       | EventFacade @PreAuthorize ADMIN/OWNER/SUPERADMIN + tenant scope |
 * | lifecycle publish         | POST /events/{id}/publish                     | same; only a DRAFT event          |
 * | lifecycle hide / unhide   | PUT /events/{id}/hide?hidden=                 | same                               |
 * | lifecycle set_state       | PUT /events/{id}/state/{ACTIVE|PAUSED}        | same; other states answer 400     |
 * | assistant content         | PUT /events/{id}/assistant-content            | same; tenant = caller's tenant    |
 * | create coupons            | POST /events/{id}/coupons, /coupons/bulk      | same                               |
 * | invite attendees          | POST /events/{id}/attendants/invite           | requireWritableEventItem          |
 * | ticket resend             | POST /tickets/{id}/resend                     | TicketFacade ADMIN/OWNER/SUPERADMIN, ticket of the caller's tenant |
 * | ticket assign             | POST /tickets/{id}/assign/change              | same                               |
 *
 * Adapted from the coverage-gap doc: `/events/{id}/draft` does not exist (a draft is created by
 * `POST /events/draft` with a whole event body, which this connector does not build), and
 * `/tickets/{id}/assign` is the fan-side route (the caller must OWN the ticket); the admin route is
 * `/tickets/{id}/assign/change`.
 *
 * ## Findings that shape the tool
 *
 * - `clone` creates the copy ACTIVE with its tickets generated (not a draft, despite the OpenAPI text).
 * - `state/ACTIVE` on a DRAFT event would make it active without generating tickets (it skips
 *   `publish`), so `set_state` reads the event first and refuses to move a DRAFT.
 * - nev-api does not run bean validation on the bulk coupon body, and a null `usesLimit` throws per
 *   coupon, so every range is validated here.
 *
 * @module tools/event-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { NeventApiError } from '../clients/base-client.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asRecord, asArray, pick } from './read-support.js';
import {
  writeAnnotations,
  confirmationRequired,
  projectCoupon,
  eventStateOf,
  eventNameOf,
  auditAction,
} from './ops-support.js';
import {
  EventLifecycleSchema,
  UpdateEventAssistantContentSchema,
  CreateCouponsSchema,
  InviteAttendeesSchema,
  TicketSupportSchema,
  COUPON_BULK_USES_CONFIRM_ABOVE,
  type EventLifecycleAction,
} from '../schemas/event-ops.js';
import { maskPiiInString } from './logging.js';
import type { NeventErrorEnvelope } from '../types/common.js';

// ---------------------------------------------------------------------------
// nevent_event_lifecycle
// ---------------------------------------------------------------------------

/** Effect of each lifecycle action, shown to the user before they agree. */
function lifecycleConsequence(action: EventLifecycleAction, state: string | undefined): string {
  switch (action) {
    case 'publish':
      return 'the event goes LIVE: it becomes visible to the public and tickets go on sale. There is no unpublish; afterwards it can only be hidden or have sales paused.';
    case 'hide':
      return 'the event disappears from the public listings (people with the direct link can still open it).';
    case 'unhide':
      return 'the event appears in the public listings again.';
    case 'set_state':
      return state === 'PAUSED'
        ? 'ticket sales stop: nobody can buy tickets until sales are resumed.'
        : 'ticket sales resume: the event is on sale again.';
    case 'clone':
      return 'a copy of the event is created LIVE and on sale (ticket types, experiences and sponsors copied, tickets generated). It is not a draft: hide it or pause its sales if it must not be public yet.';
  }
}

/** Whether the event read from nev-api is hidden. */
function isHidden(raw: unknown): boolean {
  const root = asRecord(raw);
  return asRecord(root['event'] ?? raw)['hidden'] === true;
}

// ---------------------------------------------------------------------------
// nevent_create_coupons
// ---------------------------------------------------------------------------

/** Pages of 200 read when checking that a code is free (nev-api does not check it reliably). */
const COUPON_DUP_PAGE_SIZE = 200;
const COUPON_DUP_MAX_PAGES = 5;

/**
 * Whether `code` is already a coupon code of the event (case-insensitive), reading at most
 * {@link COUPON_DUP_MAX_PAGES} pages. nev-api's own duplicate check compares the code with the
 * TENANT id instead of the event id, so it never fires.
 *
 * @returns `exists` and whether every coupon of the event was inspected (`complete`).
 */
async function couponCodeExists(api: WriteApi, eventId: string, code: string): Promise<{ exists: boolean; complete: boolean }> {
  const wanted = code.toLowerCase();
  for (let page = 0; page < COUPON_DUP_MAX_PAGES; page++) {
    const raw = await api.nevApiGet(`/events/${eventId}/coupons/paginated`, {
      page,
      size: COUPON_DUP_PAGE_SIZE,
      sortBy: 'createdAt',
      sortDir: 'desc',
    });
    const paged = asRecord(raw);
    if (asArray(raw).some((c) => String(asRecord(c)['code'] ?? '').toLowerCase() === wanted)) {
      return { exists: true, complete: true };
    }
    const totalPages = typeof paged['totalPages'] === 'number' ? paged['totalPages'] : 1;
    if (page + 1 >= totalPages) return { exists: false, complete: true };
  }
  return { exists: false, complete: false };
}

/** Without a readable ticket price, a fixed discount of this many whole euros or more needs confirmation. */
const COUPON_FIXED_CONFIRM_FALLBACK_EUROS = 100;

/**
 * Lowest price (in whole euros) among the PRICED ticket types a coupon can apply to, or `undefined`
 * when it cannot be read. A fixed discount that reaches the cheapest priced type already makes that
 * type free, so that is the figure to compare with (not the most expensive one).
 *
 * The types considered are those the coupon is restricted to, when it is restricted (even if one
 * is switched off), otherwise every ACTIVE, not deleted type. nev-api stores `regularPrice` in cents
 * and applies a fixed discount as `discountValue * 100` cents capped at the price.
 */
async function cheapestTicketPriceEuros(api: WriteApi, eventId: string, restrictedTypes: readonly string[] | undefined): Promise<number | undefined> {
  try {
    const types = asArray(await api.nevApiGet(`/events/${eventId}/tickets/types`));
    const restricted = (restrictedTypes?.length ?? 0) > 0;
    const prices = types
      .filter((t) => {
        const type = asRecord(t);
        if (type['deletedAt'] != null) return false;
        return restricted ? restrictedTypes!.includes(String(type['id'])) : type['active'] !== false;
      })
      .map((t) => asRecord(t)['regularPrice'])
      .filter((p): p is number => typeof p === 'number' && p > 0);
    return prices.length > 0 ? Math.min(...prices) / 100 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What makes a coupon high-risk: each reason is plain language for the user. Empty = no consent needed.
 * A coupon is a public code, so these are the cases where a leaked or guessed code costs real money.
 */
async function couponRisks(
  api: WriteApi,
  params: {
    event_id: string;
    discount_type: 'percentage' | 'fixed';
    discount_value: number;
    uses_limit?: number | undefined;
    restricted_ticket_types?: string[] | undefined;
  },
  bulk: boolean
): Promise<string[]> {
  const risks: string[] = [];
  if (params.discount_type === 'percentage' && params.discount_value >= 100) {
    risks.push('a 100 % discount makes the tickets FREE for anyone who has the code');
  }
  if (params.discount_type === 'fixed') {
    const cheapest = await cheapestTicketPriceEuros(api, params.event_id, params.restricted_ticket_types);
    if (cheapest !== undefined) {
      if (params.discount_value >= cheapest) {
        risks.push(`a fixed discount of ${params.discount_value} euros covers the full price of a ticket (the cheapest ticket type it applies to costs ${cheapest} euros): that ticket becomes FREE for anyone who has the code`);
      }
    } else if (params.discount_value >= COUPON_FIXED_CONFIRM_FALLBACK_EUROS) {
      risks.push(`a fixed discount of ${params.discount_value} euros is very large and the ticket prices could not be read to check it is below the price`);
    }
  }
  if (!bulk && (params.uses_limit === undefined || params.uses_limit === 0)) {
    risks.push('the coupon has UNLIMITED uses: anyone with the code can redeem it any number of times');
  }
  if (bulk && (params.uses_limit ?? 0) > COUPON_BULK_USES_CONFIRM_ABOVE) {
    risks.push(`each coupon can be used ${params.uses_limit} times (more than ${COUPON_BULK_USES_CONFIRM_ABOVE})`);
  }
  return risks;
}

/** Throws nothing: refuse-with-preview for a high-risk coupon that was not confirmed. */
function couponConfirmation(params: { event_id: string; discount_type: string; discount_value: number; uses_limit?: number | undefined; quantity?: number | undefined }, risks: string[]): NeventErrorEnvelope {
  return confirmationRequired('confirmed', 'create_coupons', `this creates ${params.quantity ?? 1} coupon(s) with a risk: ${risks.join('; ')}.`, {
    eventId: params.event_id,
    discountType: params.discount_type,
    discountValue: params.discount_value,
    usesLimit: params.uses_limit ?? 0,
    ...(params.quantity !== undefined ? { quantity: params.quantity } : {}),
  });
}

// ---------------------------------------------------------------------------
// nevent_invite_attendees
// ---------------------------------------------------------------------------

/** `ana.garcia@example.com` -> `a***@example.com`: enough to tell which invitation, no full address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '[email]';
  return `${email[0]}***${email.slice(at)}`;
}

/** Error codes after which the next invitations would fail the same way: stop instead of retrying. */
const STOP_ON_CODES = new Set(['forbidden', 'invalid_token', 'rate_limit_exceeded', 'missing_token', 'network_error']);

/** Page size of the attendee search used to find an invitee's existing ticket. */
const ATTENDEE_LOOKUP_SIZE = 50;

/**
 * Whether `email` already holds a ticket for the event, read from the event's attendee list
 * (`GET /events/{id}/attendants?search=`; the search is a case-insensitive SUBSTRING match, so the
 * rows are compared for an exact address). nev-api's invite endpoint does NOT reject someone who
 * already has a ticket (`uniqueOwner=false`): it issues another ticket and e-mail.
 *
 * @returns `true` / `false`, or `'inconclusive'` when more rows matched than were read and none is exact.
 * @throws `NeventApiError` when the attendee list cannot be read (permission, network...).
 */
async function hasTicketForEvent(api: WriteApi, eventId: string, email: string): Promise<boolean | 'inconclusive'> {
  const raw = await api.nevApiGet(`/events/${eventId}/attendants`, { page: 0, size: ATTENDEE_LOOKUP_SIZE, search: email });
  const wanted = email.toLowerCase();
  const rows = Array.isArray(raw) ? raw : asArray(asRecord(raw)['content']);
  if (rows.some((row) => String(asRecord(row)['email'] ?? '').toLowerCase() === wanted)) return true;
  const total = asRecord(raw)['totalElements'];
  return typeof total === 'number' && total > rows.length ? 'inconclusive' : false;
}

interface InviteResult {
  index: number;
  email: string;
  status: 'invited' | 'failed' | 'not_attempted' | 'skipped_existing';
  error_code?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Register the 5 event action tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerEventOpsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_event_lifecycle
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_event_lifecycle',
    'Change what the public sees of an event. publish: take a DRAFT event live (no unpublish exists). hide / unhide: remove the event from the public listings or show it again (the direct link keeps working). set_state: pause ticket sales (state PAUSED) or resume them (state ACTIVE) on a live event. clone: copy an event with its ticket types, experiences and sponsors; the copy is created LIVE and on sale, not as a draft. Every action is visible to the public and needs confirmed=true, which you may only set after the user explicitly agreed to that action on that named event; the first call without it changes nothing and returns the event name, state and what would happen. The tool reads the event first and refuses what does not fit: publish only works on a DRAFT, set_state not on a DRAFT, and a no-op (already hidden, already paused) changes nothing. To edit the event content (dates, tickets, description) use the Nevent admin panel: this connector cannot. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: publicar evento, ocultar / mostrar evento, pausar / reanudar ventas, duplicar / clonar evento, evento visible (Contenido > Experiencias).',
    EventLifecycleSchema,
    writeAnnotations('Event lifecycle (clone, publish, hide, set state)', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_event_lifecycle');
      if (denied) return err(denied);

      const action: EventLifecycleAction = params.action;
      if (action === 'set_state' && params.state === undefined) {
        return err(invalidRequest('Action "set_state" needs state: PAUSED (stop sales) or ACTIVE (resume sales).', 'state_required', 'state'));
      }
      if (action !== 'set_state' && params.state !== undefined) {
        return err(invalidRequest('"state" only applies to action "set_state".', 'param_not_applicable', 'state'));
      }

      const id = params.event_id;
      try {
        const event = await api.nevApiGet(`/events/${id}`);
        const state = eventStateOf(event);
        const hidden = isHidden(event);
        const preview = { id, name: eventNameOf(event), state, hidden };

        // Refuse what the event cannot do, and skip no-ops, before asking anyone for consent.
        if (action === 'publish' && state !== 'DRAFT') {
          return err(invalidRequest(`Only a DRAFT event can be published; this one is ${state ?? 'in an unknown state'}.`, 'invalid_event_state', 'action'));
        }
        if (action === 'set_state') {
          if (state !== 'ACTIVE' && state !== 'PAUSED') {
            return err(
              invalidRequest(
                `Sales can only be paused or resumed on a live event (ACTIVE or PAUSED); this one is ${state ?? 'in an unknown state'}. A DRAFT event goes live with action "publish".`,
                'invalid_event_state',
                'action'
              )
            );
          }
          if (state === params.state) {
            return ok({ action, event_id: id, done: true, unchanged: true, message: `The event is already ${state}.` });
          }
        }
        if ((action === 'hide' && hidden) || (action === 'unhide' && !hidden)) {
          return ok({ action, event_id: id, done: true, unchanged: true, message: `The event is already ${hidden ? 'hidden' : 'visible'}.` });
        }

        if (params.confirmed !== true) {
          return err(confirmationRequired('confirmed', action, lifecycleConsequence(action, params.state), preview));
        }

        let result: Record<string, unknown> = {};
        switch (action) {
          case 'publish':
            await api.nevApi('POST', `/events/${id}/publish`);
            break;
          case 'hide':
          case 'unhide':
            await api.nevApi('PUT', `/events/${id}/hide`, undefined, { hidden: action === 'hide' });
            break;
          case 'set_state':
            await api.nevApi('PUT', `/events/${id}/state/${params.state}`);
            result = { state: params.state };
            break;
          case 'clone': {
            const created = (await api.nevApi('POST', `/events/${id}/clone`)).data;
            result = { new_event: pick(created, ['id', 'url']), note: 'The copy is LIVE and on sale. Hide it or pause its sales if it must not be public yet.' };
            break;
          }
        }
        auditAction('nevent_event_lifecycle', { action, eventId: id, state: params.state, newEventId: asRecord(result['new_event'])['id'] });
        return ok({ action, event_id: id, done: true, ...result });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_update_event_assistant_content
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_update_event_assistant_content',
    'Set what the support assistant (the WhatsApp / chat bot that answers attendees\' questions) knows about ONE event: min_age (minimum age), access_rules (free text: dress code, ID, bags, re-entry) and faqs (question and answer pairs). Only the fields you send change. faqs REPLACES the whole list (an empty array deletes all), so read the current ones first (nevent_get_event, view details) and send the full final list; because attendees will be told these answers, faqs needs confirmed=true after the user agreed to the final list. Write answers as plain facts the organizer is happy to see repeated to attendees: the text is shown to them. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: preguntas frecuentes, FAQ del evento, normas de acceso, edad mínima, asistente / chatbot del evento.',
    UpdateEventAssistantContentSchema,
    writeAnnotations('Update event assistant content', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_update_event_assistant_content');
      if (denied) return err(denied);

      const body: Record<string, unknown> = {};
      if (params.min_age !== undefined) body['minAge'] = params.min_age;
      if (params.access_rules !== undefined) body['accessRules'] = params.access_rules;
      if (params.faqs !== undefined) body['faqs'] = params.faqs.map((f) => ({ question: f.question, answer: f.answer }));
      if (Object.keys(body).length === 0) {
        return err(invalidRequest('Nothing to change: send min_age, access_rules or faqs.', 'nothing_to_update'));
      }
      if (params.faqs !== undefined && params.confirmed !== true) {
        return err(
          confirmationRequired(
            'confirmed',
            'update_event_assistant_content',
            params.faqs.length === 0
              ? 'ALL the FAQs of the event are deleted.'
              : `the FAQs of the event are REPLACED by these ${params.faqs.length} entries, and attendees will be given these answers.`,
            { id: params.event_id, faqCount: params.faqs.length }
          )
        );
      }

      try {
        await api.nevApi('PUT', `/events/${params.event_id}/assistant-content`, body);
        auditAction('nevent_update_event_assistant_content', { eventId: params.event_id, fields: Object.keys(body) });
        return ok({ done: true, event_id: params.event_id, updated: Object.keys(body) });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_create_coupons
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_create_coupons',
    'Create discount coupons for ONE event. Pass code to create that single coupon, or quantity (1-100) to create that many with generated unique codes. discount_type percentage (0-100 %) or fixed (WHOLE euros off each ticket); uses_limit = how many times each coupon can be redeemed (bulk: at least 1; single coupon: 0 or omitted = unlimited); optional restriction to ticket types, experiences or complements. Coupons are public discount codes: anyone who has a code can use it. A high-risk coupon needs confirmed=true after the user agreed to that exact risk (the first call without it creates nothing and returns what is risky): a 100 % discount, a fixed discount that covers the full price of a ticket, i.e. reaches the CHEAPEST priced ticket type it applies to (100 euros or more when prices cannot be read), unlimited uses on a single coupon (uses_limit 0 or omitted), or more than 1000 uses per bulk coupon. A single code is checked against the event\'s existing codes first (a duplicate would break checkout). Returns the created coupons with their codes. To read or export coupons use nevent_list_coupons. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: cupones, códigos de descuento, promocionales, códigos promo (Contenido > Experiencias > Cupones).',
    CreateCouponsSchema,
    writeAnnotations('Create coupons', { destructive: false, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_create_coupons');
      if (denied) return err(denied);

      const bulk = params.code === undefined;
      if (bulk && params.quantity === undefined) {
        return err(invalidRequest('Pass code (one coupon) or quantity (1-100 coupons with generated codes).', 'code_or_quantity_required', 'quantity'));
      }
      if (!bulk && params.quantity !== undefined) {
        return err(invalidRequest('code and quantity are alternatives: a single coupon has no quantity.', 'param_not_applicable', 'quantity'));
      }
      if (params.discount_type === 'percentage' && params.discount_value > 100) {
        return err(invalidRequest('A percentage discount cannot exceed 100.', 'invalid_discount', 'discount_value'));
      }
      if (params.discount_type === 'fixed' && !Number.isInteger(params.discount_value)) {
        return err(invalidRequest('A fixed discount is in whole euros (nev-api drops decimals): send an integer.', 'invalid_discount', 'discount_value'));
      }
      if (bulk && (params.uses_limit === undefined || params.uses_limit < 1)) {
        return err(invalidRequest('Bulk coupons need uses_limit of at least 1 (nev-api cannot create unlimited bulk coupons; create a single coupon with a code for that).', 'uses_limit_required', 'uses_limit'));
      }

      const restrictions: Record<string, string[]> = {};
      if (params.restricted_ticket_types?.length) restrictions['restrictedTicketTypes'] = params.restricted_ticket_types;
      if (params.restricted_experiences?.length) restrictions['restrictedExperiences'] = params.restricted_experiences;
      if (params.restricted_complements?.length) restrictions['restrictedComplements'] = params.restricted_complements;

      const id = params.event_id;
      try {
        if (bulk) {
          const risks = await couponRisks(api, params, true);
          if (risks.length > 0 && params.confirmed !== true) return err(couponConfirmation(params, risks));
          const data = asRecord(
            (
              await api.nevApi('POST', `/events/${id}/coupons/bulk`, {
                quantity: params.quantity,
                ...(params.name !== undefined ? { name: params.name } : {}),
                discountType: params.discount_type,
                discountValue: params.discount_value,
                usesLimit: params.uses_limit,
                ...restrictions,
              })
            ).data
          );
          const created = asArray(data['coupons']);
          const errors = asArray(data['errors']);
          auditAction('nevent_create_coupons', { eventId: id, requested: params.quantity, created: created.length });
          return ok({
            event_id: id,
            done: created.length > 0,
            total_requested: data['totalRequested'] ?? params.quantity,
            total_created: data['totalCreated'] ?? created.length,
            coupons: created.map(projectCoupon),
            ...(errors.length > 0 ? { errors: errors.slice(0, 10), errors_total: errors.length } : {}),
          });
        }

        const code = params.code as string;
        const duplicate = await couponCodeExists(api, id, code);
        if (duplicate.exists) {
          return err(invalidRequest(`The event already has a coupon with code "${code}". Choose another code.`, 'coupon_code_exists', 'code'));
        }
        const risks = await couponRisks(api, params, false);
        if (risks.length > 0 && params.confirmed !== true) return err(couponConfirmation(params, risks));
        const created = (
          await api.nevApi('POST', `/events/${id}/coupons`, {
            code,
            name: params.name ?? code,
            discountType: params.discount_type,
            discountValue: params.discount_value,
            usesLimit: params.uses_limit ?? 0,
            ...(Object.keys(restrictions).length > 0 ? { hasRestrictions: true, ...restrictions } : {}),
          })
        ).data;
        auditAction('nevent_create_coupons', { eventId: id, requested: 1, created: 1 });
        return ok({
          event_id: id,
          done: true,
          coupons: [projectCoupon(created)],
          ...(duplicate.complete ? {} : { note: 'The code was checked against the 1,000 most recent coupons only.' }),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_invite_attendees
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_invite_attendees',
    'Invite people to ONE event with complimentary tickets: each invitee gets quantity (default 1) tickets of ticket_type_id at no charge, recorded as an invitation (not a sale). notify_invitees true sends each of them a real e-mail with their ticket now; false assigns the tickets silently. Up to 25 people per call, processed one by one: the answer lists each result (invited / failed with the reason / not attempted after a failure that would repeat, such as missing permission or a rate limit), so a partial result is reported honestly and you must not blindly retry the ones already invited. Invitations use up ticket inventory and cannot be undone from this connector; the user must have seen the event, the ticket type, the people and whether they are e-mailed before you set confirmed=true. nev-api does NOT refuse someone who is already invited or attending: inviting the same e-mail again creates ADDITIONAL tickets (and another e-mail when notify_invitees is true). So before inviting, this tool looks each address up in the attendee list of the event and SKIPS (status skipped_existing) anyone who already has a ticket, unless allow_duplicates=true; the lookup can only see the e-mail the attendee list shows. If the result is partial, do NOT retry the whole list: retry only the invitees with status failed or not_attempted. Get the ticket type id with nevent_get_event (view tickets). The e-mail addresses are personal data: they are not kept in this connector\'s logs and come back masked. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: invitar asistentes, entradas de cortesía, invitaciones, lista de invitados, invitación a evento (Contenido > Experiencias > Asistentes).',
    InviteAttendeesSchema,
    writeAnnotations('Invite attendees to an event', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_invite_attendees');
      if (denied) return err(denied);

      const seen = new Set<string>();
      for (const invitee of params.invitees) {
        const key = invitee.email.toLowerCase();
        if (seen.has(key)) {
          return err(invalidRequest('The same e-mail appears twice in invitees. Send each person once (use quantity for several tickets).', 'duplicate_invitee', 'invitees'));
        }
        seen.add(key);
      }

      const id = params.event_id;
      const results: InviteResult[] = [];
      let stopped: string | undefined;

      for (const [index, invitee] of params.invitees.entries()) {
        const masked = maskEmail(invitee.email);
        if (stopped !== undefined) {
          results.push({ index, email: masked, status: 'not_attempted', error_code: stopped });
          continue;
        }
        try {
          if (params.allow_duplicates !== true) {
            const existing = await hasTicketForEvent(api, id, invitee.email);
            if (existing === true) {
              results.push({ index, email: masked, status: 'skipped_existing', error_code: 'already_has_ticket' });
              continue;
            }
            if (existing === 'inconclusive') {
              results.push({
                index,
                email: masked,
                status: 'failed',
                error_code: 'duplicate_check_inconclusive',
                error: 'Could not tell whether this person already has a ticket (too many similar attendees). Nobody was invited; confirm with the user and retry only this one with allow_duplicates=true.',
              });
              continue;
            }
          }
          await api.nevApi('POST', `/events/${id}/attendants/invite`, {
            email: invitee.email,
            notifyUser: params.notify_invitees,
            cartCreation: {
              eventId: id,
              language: params.language ?? 'es',
              items: [{ id: params.ticket_type_id, type: 'ticket', quantity: invitee.quantity ?? 1, upsell: [], upgrade: false }],
            },
          });
          results.push({ index, email: masked, status: 'invited' });
        } catch (caught) {
          const envelope: NeventErrorEnvelope = explainError(caught);
          results.push({ index, email: masked, status: 'failed', error_code: envelope.error.code, error: maskPiiInString(envelope.error.message).slice(0, 300) });
          if (caught instanceof NeventApiError && STOP_ON_CODES.has(caught.neventError.code)) {
            stopped = caught.neventError.code;
          }
        }
      }

      const invited = results.filter((r) => r.status === 'invited').length;
      auditAction('nevent_invite_attendees', {
        eventId: id,
        ticketTypeId: params.ticket_type_id,
        requested: params.invitees.length,
        invited,
        skippedExisting: results.filter((r) => r.status === 'skipped_existing').length,
        notified: params.notify_invitees,
      });
      const failed = results.filter((r) => r.status === 'failed').length;
      const notAttempted = results.filter((r) => r.status === 'not_attempted').length;
      const skipped = results.filter((r) => r.status === 'skipped_existing').length;
      const body = {
        event_id: id,
        notify_invitees: params.notify_invitees,
        requested: params.invitees.length,
        invited,
        skipped_existing: skipped,
        failed,
        not_attempted: notAttempted,
        results,
        ...(failed + notAttempted > 0
          ? {
              note:
                'Partial result. Do NOT retry the whole list: the invitees with status "invited" already have their tickets and inviting them again would create more tickets (and e-mails). Retry only the ones with status "failed" or "not_attempted", after fixing the cause.',
            }
          : {}),
        ...(skipped > 0
          ? { skipped_note: 'Invitees with status "skipped_existing" already have a ticket for this event, so nothing was created for them. Pass allow_duplicates=true only if the user wants extra tickets for them.' }
          : {}),
      };
      // Nothing worked: say so as an error so the model does not report success.
      if (invited === 0 && (skipped === 0 || failed > 0)) {
        const first = results.find((r) => r.status === 'failed');
        return err({
          error: {
            type: 'api_error',
            message: `No invitation was created. First failure: ${first?.error ?? 'unknown'} Details: ${JSON.stringify(body)}`,
            code: first?.error_code ?? 'invite_failed',
          },
        });
      }
      return ok(body);
    }
  );

  // -------------------------------------------------------------------------
  // nevent_ticket_support
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_ticket_support',
    'Customer-support actions on ONE existing ticket. resend: send the ticket e-mail again (QR and access details) to the ticket\'s current owner, at the address the ticket already has (it cannot be redirected); use it when someone did not receive their ticket. assign: move the ticket to another person (email): the previous owner loses it and the new owner is e-mailed the ticket (the person who bought keeps the purchase record). Both send a real e-mail, so confirmed must be the literal true, set only after the user agreed to that exact action on that ticket. Get ticket ids from nevent_list_sales (detail with purchase_id). The new owner\'s e-mail is personal data and is not kept in this connector\'s logs. Scoped to the active tenant by the session JWT: a ticket of another organization answers not found. Requires the Admin or Owner role. Also known as: reenviar entrada, reenviar ticket, cambiar titular, reasignar entrada, transferir entrada (atención al cliente).',
    TicketSupportSchema,
    writeAnnotations('Ticket support (resend, assign)', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_ticket_support');
      if (denied) return err(denied);

      if (params.action === 'assign' && params.email === undefined) {
        return err(invalidRequest('Action "assign" needs email: the person who will own the ticket.', 'email_required', 'email'));
      }
      if (params.action === 'resend' && params.email !== undefined) {
        return err(invalidRequest('"email" only applies to action "assign": a resend always goes to the current owner.', 'param_not_applicable', 'email'));
      }

      const id = encodeURIComponent(params.ticket_id);
      try {
        if (params.action === 'resend') {
          await api.nevApi('POST', `/tickets/${id}/resend`);
        } else {
          await api.nevApi('POST', `/tickets/${id}/assign/change`, { email: params.email });
        }
        auditAction('nevent_ticket_support', { action: params.action, ticketId: params.ticket_id });
        return ok({ action: params.action, ticket_id: params.ticket_id, done: true });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
