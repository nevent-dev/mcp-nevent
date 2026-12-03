/**
 * Zod validation schemas for the WhatsApp template tools (coverage phase 3).
 *
 *  1. nevent_list_whatsapp_templates  — READ:  nev-api GET /admin/whatsapp/templates[/filter|/approved|/{id}] and GET /admin/whatsapp/config/pricing-analytics
 *  2. nevent_manage_whatsapp_template — WRITE: nev-api POST/PUT/DELETE /admin/whatsapp/templates[/{id}] (a local DRAFT; nothing reaches Meta)
 *  3. nevent_submit_whatsapp_template — DELETE class: nev-api POST /admin/whatsapp/templates/{id}/submit (sends the DRAFT to Meta for review)
 *
 * The tenant is never a parameter: nev-api resolves it from the JWT and answers a template of another
 * organization with 404.
 *
 * Only STANDARD text templates (optional TEXT header, footer and QUICK_REPLY / URL / PHONE_NUMBER buttons)
 * are created or edited here. CAROUSEL templates, media headers (they need an upload) and AUTHENTICATION
 * templates (OTP format) stay in the admin panel.
 *
 * @module schemas/whatsapp
 */

import { z } from 'zod';

/** WhatsApp template ids are Mongo ObjectIds today; the pattern only keeps path-breaking characters out. */
export const whatsappTemplateIdParam = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a WhatsApp template ID')
  .describe('WhatsApp template ID. Get it from nevent_list_whatsapp_templates.');

/** Template lifecycle states nev-api filters by. */
export const WHATSAPP_TEMPLATE_STATUSES = [
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'FLAGGED',
  'PAUSED',
  'DISABLED',
  'IN_APPEAL',
  'REINSTATED',
  'LOCKED',
  'LIMIT_EXCEEDED',
] as const;

/** Template categories Meta bills differently. */
export const WHATSAPP_TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'] as const;

/** Categories this connector can create (AUTHENTICATION templates have a fixed OTP format: admin panel). */
export const WHATSAPP_CREATABLE_CATEGORIES = ['MARKETING', 'UTILITY'] as const;

export const WHATSAPP_QUALITY_SCORES = ['GREEN', 'YELLOW', 'RED', 'UNKNOWN'] as const;

/** Read views of `nevent_list_whatsapp_templates`. */
export const WHATSAPP_TEMPLATE_VIEWS = ['list', 'get', 'approved', 'pricing'] as const;
export type WhatsAppTemplateView = (typeof WHATSAPP_TEMPLATE_VIEWS)[number];

export const WHATSAPP_LIST_DEFAULT_SIZE = 20;
export const WHATSAPP_LIST_MAX_SIZE = 50;

/** Widest pricing window accepted (one year). */
export const WHATSAPP_PRICING_MAX_DAYS = 366;

/** Breakdown dimensions of the pricing analytics (the business phone number is not offered). */
export const WHATSAPP_PRICING_DIMENSIONS = ['COUNTRY', 'PRICING_CATEGORY', 'PRICING_TYPE', 'TIER'] as const;
export const WHATSAPP_PRICING_CATEGORIES = [
  'AUTHENTICATION',
  'AUTHENTICATION_INTERNATIONAL',
  'MARKETING',
  'UTILITY',
  'SERVICE',
  'REFERRAL_CONVERSION',
] as const;
export const WHATSAPP_PRICING_GRANULARITIES = ['DAILY', 'MONTHLY'] as const;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD');

/** Language code of a template: `es`, `en`, `es_ES`, `pt_BR`. */
const languageCode = z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Must be a language code such as es, en or es_ES');

// ---------------------------------------------------------------------------
// nevent_list_whatsapp_templates
// ---------------------------------------------------------------------------

/**
 * Input schema for `nevent_list_whatsapp_templates`.
 */
export const ListWhatsAppTemplatesSchema = {
  view: z
    .enum(WHATSAPP_TEMPLATE_VIEWS)
    .optional()
    .describe(
      'list (default): the templates of the organization, filterable by status, category, quality and language. ' +
      'approved: only the templates that can be sent right now (APPROVED / REINSTATED), as the WhatsApp campaign editor offers them. ' +
      'get: one template in full (needs template_id): body, header, footer, buttons, variables, Meta review result and rejection reason. ' +
      'pricing: what Meta billed for the WhatsApp messages in a period (needs start_date and end_date): volume and cost per day or month, optionally by country, category or type.'
    ),

  template_id: whatsappTemplateIdParam.optional().describe('Only for view "get": the template ID.'),

  status: z.array(z.enum(WHATSAPP_TEMPLATE_STATUSES)).min(1).max(6).optional().describe('Only for view "list": keep templates in any of these states.'),
  category: z.array(z.enum(WHATSAPP_TEMPLATE_CATEGORIES)).min(1).max(3).optional().describe('Only for view "list": keep templates of these categories.'),
  quality_score: z.array(z.enum(WHATSAPP_QUALITY_SCORES)).min(1).max(4).optional().describe('Only for view "list": keep templates with these Meta quality ratings (GREEN is good, RED is at risk of being paused).'),
  language: z.array(languageCode).min(1).max(5).optional().describe('Only for view "list": keep templates in these languages.'),

  q: z.string().trim().min(1).max(100).optional().describe('Only for views "list" and "approved": text to look for in the template name.'),
  page: z.number().int().min(0).max(1000).optional().describe('Only for views "list" and "approved": page number, from 0.'),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(WHATSAPP_LIST_MAX_SIZE)
    .optional()
    .describe(`Only for views "list" and "approved": templates per page (default ${WHATSAPP_LIST_DEFAULT_SIZE}, max ${WHATSAPP_LIST_MAX_SIZE}).`),

  start_date: isoDay.optional().describe('Only for view "pricing": first day of the period, YYYY-MM-DD (UTC).'),
  end_date: isoDay.optional().describe(`Only for view "pricing": last day of the period, YYYY-MM-DD (UTC). At most ${WHATSAPP_PRICING_MAX_DAYS} days after start_date.`),
  granularity: z.enum(WHATSAPP_PRICING_GRANULARITIES).optional().describe('Only for view "pricing": DAILY (default) or MONTHLY.'),
  dimensions: z
    .array(z.enum(WHATSAPP_PRICING_DIMENSIONS))
    .min(1)
    .max(4)
    .optional()
    .describe('Only for view "pricing": break the figures down by these dimensions (when omitted, Meta applies its own breakdown, usually by category, type, country and tier).'),
  pricing_categories: z
    .array(z.enum(WHATSAPP_PRICING_CATEGORIES))
    .min(1)
    .max(6)
    .optional()
    .describe('Only for view "pricing": keep only these Meta billing categories (e.g. MARKETING).'),
  country_codes: z
    .array(z.string().regex(/^[A-Z]{2}$/, 'Must be an ISO country code such as ES'))
    .min(1)
    .max(10)
    .optional()
    .describe('Only for view "pricing": keep only these recipient countries (ISO codes, e.g. ES).'),
};

// ---------------------------------------------------------------------------
// nevent_manage_whatsapp_template
// ---------------------------------------------------------------------------

export const WHATSAPP_MANAGE_ACTIONS = ['create', 'update', 'delete'] as const;
export type WhatsAppManageAction = (typeof WHATSAPP_MANAGE_ACTIONS)[number];

/** Meta limits, checked here so the model gets a clear error before the call. */
export const WHATSAPP_BODY_MAX = 1024;
export const WHATSAPP_HEADER_MAX = 60;
export const WHATSAPP_FOOTER_MAX = 60;
export const WHATSAPP_BUTTONS_MAX = 10;

/** Button kinds this connector offers. */
export const WHATSAPP_BUTTON_TYPES = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'] as const;

/** One button of a template. */
export const WhatsAppButtonSchema = z
  .object({
    type: z.enum(WHATSAPP_BUTTON_TYPES).describe('QUICK_REPLY (a reply the person taps), URL (opens a web page; needs url) or PHONE_NUMBER (starts a call; needs phone_number).'),
    text: z.string().trim().min(1).max(25).describe('Button label, at most 25 characters.'),
    url: z
      .string()
      .trim()
      .url()
      .max(2000)
      .refine((v) => !v.includes('{{'), { message: 'Dynamic URLs ({{variable}}) are set in the Nevent admin panel' })
      .optional()
      .describe('Only for type URL: a fixed web address (https). Addresses with a {{variable}} are set in the Nevent admin panel.'),
    phone_number: z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, 'Must be a phone number').optional().describe('Only for type PHONE_NUMBER: the number to call, with country code (the business line, not a contact).'),
  })
  .strict();

/**
 * Input schema for `nevent_manage_whatsapp_template`.
 */
export const ManageWhatsAppTemplateSchema = {
  action: z
    .enum(WHATSAPP_MANAGE_ACTIONS)
    .describe(
      'create: a new DRAFT template (nothing is sent to Meta). ' +
      'update: change a DRAFT template (only the fields you send change; send an empty string to remove the header or footer, an empty buttons list to remove the buttons). ' +
      'delete: remove a DRAFT or REJECTED template for good (needs confirmed=true). ' +
      'To send the DRAFT to Meta for review use nevent_submit_whatsapp_template.'
    ),

  template_id: whatsappTemplateIdParam.optional().describe('Only for actions "update" and "delete".'),

  template_name: z
    .string()
    .regex(/^[a-z0-9_]{1,512}$/, 'Lowercase letters, numbers and underscores only')
    .optional()
    .describe('Only for "create": the internal name, lowercase letters, numbers and underscores (e.g. recordatorio_evento). It cannot be changed afterwards.'),
  language: languageCode.optional().describe('Only for "create": language of the text (es, en, es_ES...). Cannot be changed afterwards. The same name can exist once per language.'),
  category: z
    .enum(WHATSAPP_CREATABLE_CATEGORIES)
    .optional()
    .describe('Only for "create": MARKETING (promotions, news; the most expensive per message) or UTILITY (transaction or event updates the person asked for). Meta decides the final category on review.'),

  body_text: z
    .string()
    .trim()
    .min(1)
    .max(WHATSAPP_BODY_MAX)
    .optional()
    .describe(`The message text, up to ${WHATSAPP_BODY_MAX} characters. Personalise with named variables such as {{name}} (each one needs an example in variable_examples). Required for "create".`),
  header_text: z
    .string()
    .trim()
    .max(WHATSAPP_HEADER_MAX)
    .optional()
    .describe(`Optional text header, up to ${WHATSAPP_HEADER_MAX} characters ("" removes it on update). Image, video and document headers are set in the admin panel.`),
  footer_text: z
    .string()
    .trim()
    .max(WHATSAPP_FOOTER_MAX)
    .optional()
    .describe(`Optional footer, up to ${WHATSAPP_FOOTER_MAX} characters ("" removes it on update).`),
  variable_examples: z
    .record(z.string().regex(/^[A-Za-z0-9_]{1,64}$/, 'Variable names are letters, numbers and underscores'), z.string().max(200))
    .optional()
    .describe('Example value for each {{variable}} of the text, e.g. {"name": "Ana"}. Meta reviews them (Nevent fills a generic one when missing). Use made-up values, never a real contact.'),
  buttons: z
    .array(WhatsAppButtonSchema)
    .max(WHATSAPP_BUTTONS_MAX)
    .optional()
    .describe('Optional buttons: up to 2 URL plus 1 PHONE_NUMBER (call to action), or up to 10 QUICK_REPLY; keep buttons of the same kind together. [] removes them on update.'),

  confirmed: z
    .boolean()
    .optional()
    .describe('Only for "delete": must be true, and only after the user explicitly agreed to delete THAT named template. Without it nothing changes and the tool answers with the template and what would happen.'),
};

// ---------------------------------------------------------------------------
// nevent_submit_whatsapp_template
// ---------------------------------------------------------------------------

/**
 * Input schema for `nevent_submit_whatsapp_template`.
 */
export const SubmitWhatsAppTemplateSchema = {
  template_id: whatsappTemplateIdParam,

  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true, and only after the user has explicitly agreed to send THAT named template to Meta for review. ' +
      'Without it nothing is sent and the tool answers with the template, what submitting means and a confirmation_token.'
    ),
  confirmation_token: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      'The confirmation_token returned by the preview (the first call without confirmed), unchanged. Required together with confirmed=true: a confirmed call without it, with an expired one (10 minutes), or whose template content changed since the preview does not send and answers a new preview.'
    ),
};
