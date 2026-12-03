/**
 * Zod validation schemas for the event action tools.
 *
 *  1. nevent_event_lifecycle                — nev-api /events/{id}/clone|publish|hide|state/{state}
 *  2. nevent_update_event_assistant_content — nev-api PUT /events/{id}/assistant-content
 *  3. nevent_create_coupons                 — nev-api POST /events/{id}/coupons[/bulk]
 *  4. nevent_list_coupons / nevent_export_coupons — nev-api GET /events/{id}/coupons/paginated | /export (READ; export hidden from bearer-passthrough and read-only clients)
 *  5. nevent_invite_attendees               — nev-api POST /events/{id}/attendants/invite
 *  6. nevent_ticket_support                 — nev-api POST /tickets/{id}/resend, POST /tickets/{id}/assign/change
 *
 * The tenant is never a parameter: nev-api resolves it from the JWT and answers an event or ticket
 * of another organization with 404.
 *
 * @module schemas/event-ops
 */

import { z } from 'zod';

/** Event identifiers are Mongo ObjectIds. */
const eventId = z
  .string()
  .regex(/^[0-9a-f]{24}$/, 'Must be a 24-character lowercase hex event ID')
  .describe('Event ID (24-char hex). Get it from nevent_list_events.');

// ---------------------------------------------------------------------------
// nevent_event_lifecycle
// ---------------------------------------------------------------------------

export const EVENT_LIFECYCLE_ACTIONS = ['clone', 'publish', 'hide', 'unhide', 'set_state'] as const;
export type EventLifecycleAction = (typeof EVENT_LIFECYCLE_ACTIONS)[number];

/** The only states nev-api's `PUT /events/{id}/state/{state}` accepts (anything else answers 400). */
export const EVENT_SETTABLE_STATES = ['ACTIVE', 'PAUSED'] as const;
export type EventSettableState = (typeof EVENT_SETTABLE_STATES)[number];

/**
 * Input schema for `nevent_event_lifecycle`.
 */
export const EventLifecycleSchema = {
  event_id: eventId,

  action: z
    .enum(EVENT_LIFECYCLE_ACTIONS)
    .describe(
      'publish: take a DRAFT event live (visible and on sale; there is no unpublish: afterwards use hide or set_state PAUSED). ' +
      'hide: remove the event from public listings (the direct link still works). unhide: show it in listings again. ' +
      'set_state: pause sales (state PAUSED) or resume them (state ACTIVE) on a live event; needs state. ' +
      'clone: copy the event with its ticket types, experiences and sponsors; the copy is created ACTIVE, i.e. LIVE and on sale, with its tickets generated (there is no draft clone). ' +
      'All of them are visible to the public and need confirmed=true.'
    ),

  state: z
    .enum(EVENT_SETTABLE_STATES)
    .optional()
    .describe('Only for action "set_state": PAUSED stops ticket sales, ACTIVE resumes them. DRAFT events are not moved with this: use publish.'),

  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true, and only after the user has explicitly agreed to THIS action on THIS event (name it to them). ' +
      'Without it nothing changes and the tool answers with the event and what would happen.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_update_event_assistant_content
// ---------------------------------------------------------------------------

export const FAQ_MAX_ENTRIES = 30;
export const FAQ_QUESTION_MAX = 300;
export const FAQ_ANSWER_MAX = 1500;
export const ACCESS_RULES_MAX = 2000;

/**
 * Input schema for `nevent_update_event_assistant_content`.
 */
export const UpdateEventAssistantContentSchema = {
  event_id: eventId,

  min_age: z.number().int().min(0).max(99).optional().describe('Minimum age in years to attend. Omit to leave it as it is.'),

  access_rules: z
    .string()
    .trim()
    .max(ACCESS_RULES_MAX)
    .optional()
    .describe('Access rules in free text (dress code, ID required, bags, re-entry...). Omit to leave as is.'),

  faqs: z
    .array(
      z
        .object({
          question: z.string().trim().min(1).max(FAQ_QUESTION_MAX),
          answer: z.string().trim().min(1).max(FAQ_ANSWER_MAX),
        })
        .strict()
    )
    .max(FAQ_MAX_ENTRIES)
    .optional()
    .describe(
      `Frequently asked questions (up to ${FAQ_MAX_ENTRIES}). This REPLACES the whole list: send the existing ones you want to keep (read them with nevent_get_event, view details) plus the new ones. ` +
      'An empty array deletes them all. Omit to leave them as they are.'
    ),

  confirmed: z
    .boolean()
    .optional()
    .describe('Must be true when faqs is sent (it replaces or clears the whole list), after the user has agreed to the final list. Not needed for min_age or access_rules alone.'),
};

// ---------------------------------------------------------------------------
// nevent_create_coupons
// ---------------------------------------------------------------------------

export const COUPON_DISCOUNT_TYPES = ['percentage', 'fixed'] as const;
export type CouponDiscountType = (typeof COUPON_DISCOUNT_TYPES)[number];

export const COUPON_BULK_MAX = 100;
export const COUPON_NAME_MAX = 100;
/** A bulk coupon with more uses than this needs explicit confirmation. */
export const COUPON_BULK_USES_CONFIRM_ABOVE = 1000;

/** Ticket types, experiences or complements a coupon is limited to. */
const restrictionIds = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(50);

/**
 * Input schema for `nevent_create_coupons`.
 *
 * Without `code` the tool creates `quantity` coupons with generated codes (bulk, 1-100);
 * with `code` it creates that one coupon.
 */
export const CreateCouponsSchema = {
  event_id: eventId,

  discount_type: z
    .enum(COUPON_DISCOUNT_TYPES)
    .describe('percentage: discount_value is a percentage 0-100 off each ticket. fixed: discount_value is WHOLE EUROS off each ticket (nev-api ignores decimals).'),

  discount_value: z
    .number()
    .min(0)
    .max(100000)
    .describe('Amount of the discount: percent (0-100) for percentage, whole euros for fixed. 100 percent gives free tickets: only if the user asked for it.'),

  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{3,40}$/, 'Letters, digits, "-" and "_", 3 to 40 characters')
    .optional()
    .describe('Create ONE coupon with this exact code (3-40 letters, digits, - or _). Omit it to generate codes automatically with quantity.'),

  quantity: z
    .number()
    .int()
    .min(1)
    .max(COUPON_BULK_MAX)
    .optional()
    .describe(`How many coupons with generated unique codes to create (1-${COUPON_BULK_MAX}). Needed when code is omitted; not allowed with code.`),

  name: z
    .string()
    .trim()
    .min(1)
    .max(COUPON_NAME_MAX)
    .optional()
    .describe('Internal name. For a bulk it becomes "<name> #1", "<name> #2"... (default "Cupón #N").'),

  uses_limit: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional()
    .describe(
      'How many times each coupon can be used. Bulk: required, at least 1 (nev-api does not create unlimited bulk coupons); more than ' + COUPON_BULK_USES_CONFIRM_ABOVE + ' needs confirmed=true. ' +
      'Single coupon: 0 or omitted means UNLIMITED uses and needs confirmed=true.'
    ),

  restricted_ticket_types: restrictionIds.optional().describe('Limit the coupon to these ticket type IDs (from nevent_get_event, view tickets).'),
  restricted_experiences: restrictionIds.optional().describe('Limit the coupon to these experience IDs.'),
  restricted_complements: restrictionIds.optional().describe('Limit the coupon to these complement IDs.'),

  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Needed only for a high-risk coupon (the first call answers with what is risky and creates nothing): a 100 % discount, a fixed discount that covers the whole price of a ticket (or 100 euros or more when prices cannot be read), ' +
      'unlimited uses on a single coupon, or more than ' + COUPON_BULK_USES_CONFIRM_ABOVE + ' uses per bulk coupon. Set it to true only after the user saw that warning and agreed.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_list_coupons
// ---------------------------------------------------------------------------

/** Sort fields the tool allows (nev-api passes the value to the database sort). */
export const COUPON_SORT_FIELDS = ['createdAt', 'currentUses', 'code', 'name', 'usesLimit'] as const;
export const LIST_COUPONS_DEFAULT_SIZE = 25;
export const LIST_COUPONS_MAX_SIZE = 100;

/**
 * Input schema for `nevent_list_coupons`.
 */
export const ListCouponsSchema = {
  event_id: eventId,

  page: z.number().int().min(0).max(1000).optional().describe('Page number, from 0.'),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(LIST_COUPONS_MAX_SIZE)
    .optional()
    .describe(`Coupons per page (default ${LIST_COUPONS_DEFAULT_SIZE}, max ${LIST_COUPONS_MAX_SIZE}).`),
  sort_by: z.enum(COUPON_SORT_FIELDS).optional().describe('Sort field (default createdAt).'),
  sort_dir: z.enum(['asc', 'desc']).optional().describe('Sort direction (default desc).'),
};

// ---------------------------------------------------------------------------
// nevent_export_coupons
// ---------------------------------------------------------------------------

/**
 * Input schema for `nevent_export_coupons`. Its own tool (not a view of `nevent_list_coupons`) so that the
 * session tool filters can hide it from the support bot and from read-only OAuth clients (decision 2026-12-03).
 */
export const ExportCouponsSchema = {
  event_id: eventId,
};

// ---------------------------------------------------------------------------
// nevent_invite_attendees
// ---------------------------------------------------------------------------

export const INVITEES_MAX = 25;
export const INVITE_QUANTITY_MAX = 10;

/**
 * Input schema for `nevent_invite_attendees`.
 */
export const InviteAttendeesSchema = {
  event_id: eventId,

  ticket_type_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a ticket type ID')
    .describe('Ticket type to give each invitee. Get the ID from nevent_get_event, view tickets.'),

  invitees: z
    .array(
      z
        .object({
          email: z.string().trim().email().max(254).describe('E-mail of the person invited.'),
          quantity: z.number().int().min(1).max(INVITE_QUANTITY_MAX).optional().describe(`Tickets for this person (default 1, max ${INVITE_QUANTITY_MAX}).`),
        })
        .strict()
    )
    .min(1)
    .max(INVITEES_MAX)
    .describe(`People to invite (1-${INVITEES_MAX}). Each one gets a complimentary ticket of the chosen type; nobody pays.`),

  language: z
    .string()
    .regex(/^[a-z]{2}$/, 'Two-letter language code, e.g. "es"')
    .optional()
    .describe('Language of the invitation e-mail and of the contact record created for new people: two letters (es, en, pt, fr...). Default "es".'),

  allow_duplicates: z
    .boolean()
    .optional()
    .describe(
      'Default false: an invitee who ALREADY has a ticket for this event (looked up by e-mail in the event\'s attendee list) is skipped and reported, because nev-api would otherwise create ANOTHER ticket (and e-mail) for the same person. ' +
      'Set true only when the user explicitly wants extra tickets for people who already have one.'
    ),

  notify_invitees: z
    .boolean()
    .describe(
      'true: each invitee receives an e-mail with their ticket NOW (a real message to a real person). ' +
      'false: the tickets are created and assigned silently; the invitee finds them in their account. Decide with the user; there is no default.'
    ),

  confirmed: z
    .literal(true)
    .describe(
      'Must be the literal value true, set only after the user has seen the event, the ticket type, the number of invitees and whether they will be e-mailed, and agreed. ' +
      'Each invitation consumes inventory and cannot be undone from here.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_ticket_support
// ---------------------------------------------------------------------------

export const TICKET_SUPPORT_ACTIONS = ['resend', 'assign'] as const;
export type TicketSupportAction = (typeof TICKET_SUPPORT_ACTIONS)[number];

/**
 * Input schema for `nevent_ticket_support`.
 */
export const TicketSupportSchema = {
  action: z
    .enum(TICKET_SUPPORT_ACTIONS)
    .describe(
      'resend: send the ticket e-mail (QR and access details) again to the ticket\'s CURRENT owner, at the address the ticket already has. ' +
      'assign: move the ticket to another person (needs email): the ticket stops being valid for the old owner and the new owner is e-mailed the ticket.'
    ),

  ticket_id: z
    .string()
    .regex(/^(?!\.+$)[A-Za-z0-9_.-]{1,80}$/, 'Must be a ticket ID (not made only of dots)')
    .describe('Ticket ID (the `id` of a ticket in a sale from nevent_list_sales with purchase_id).'),

  email: z
    .string()
    .trim()
    .email()
    .max(254)
    .optional()
    .describe('Only for action "assign": e-mail of the person who will own the ticket.'),

  confirmed: z
    .literal(true)
    .describe('Must be the literal value true, set only after the user agreed to this exact ticket action (a real e-mail is sent in both actions).'),
};
