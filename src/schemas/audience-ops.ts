/**
 * Zod validation schemas for the audience action tools.
 *
 *  1. nevent_manage_labels    — nev-api POST /labels, POST|DELETE /labels/assign/...
 *  2. nevent_update_contact   — nev-api PATCH /users/{id}/admin/personal-data,
 *                               PUT /users/{id}/admin/custom-fields,
 *                               PUT /users/{id}/admin/communication-preferences
 *  3. nevent_manage_segment   — nev-api POST /segments/{id}/clone, POST /segments/{id}/refresh (WRITE)
 *  4. nevent_segment_analysis — nev-api POST /segments/compare, GET /segments/{id}/usage (READ)
 *  5. nevent_import_status    — nev-api GET /users/load/history, GET /users/load/{jobId}/status (READ)
 *
 * Contacts are personal data: every schema keeps free text short and never accepts a free-form
 * backend payload. The tenant is never a parameter (nev-api resolves it from the JWT).
 *
 * @module schemas/audience-ops
 */

import { z } from 'zod';

/** Ids of contacts, labels, segments, jobs: nev-api accepts Mongo ids and UUIDs; keep path-breaking characters out. */
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;

const contactId = z
  .string()
  .regex(idPattern, 'Must be a contact ID')
  .describe('Contact ID. Get it from nevent_search_contacts.');

const segmentIdParam = z
  .string()
  .regex(idPattern, 'Must be a segment ID')
  .describe('Segment ID. Get it from nevent_list_segments.');

// ---------------------------------------------------------------------------
// nevent_manage_labels
// ---------------------------------------------------------------------------

export const LABEL_ACTIONS = ['create', 'assign', 'unassign'] as const;
export type LabelAction = (typeof LABEL_ACTIONS)[number];

/** Entity types nev-api's LabelAssignmentService accepts. */
export const LABEL_ENTITY_TYPES = ['events', 'users', 'campaigns', 'segments', 'templates', 'merch', 'subscribers'] as const;
export type LabelEntityType = (typeof LABEL_ENTITY_TYPES)[number];

export const LABEL_VALUE_MAX = 100;

/**
 * Input schema for `nevent_manage_labels`.
 */
export const ManageLabelsSchema = {
  action: z
    .enum(LABEL_ACTIONS)
    .describe(
      'create: make a new label (needs value). ' +
      'assign: file one item under a label (needs label_id, entity_type, entity_id). ' +
      'unassign: take one item out of a label (same params as assign); the label itself and the item are not deleted.'
    ),

  value: z
    .string()
    .trim()
    .min(1)
    .max(LABEL_VALUE_MAX)
    .optional()
    .describe('Only for action "create": the label text shown in the admin panel, e.g. "VIP 2026".'),

  label_id: z
    .string()
    .regex(idPattern, 'Must be a label ID')
    .optional()
    .describe('For assign / unassign: the label. Get it from nevent_list_labels (or from the create result).'),

  entity_type: z
    .enum(LABEL_ENTITY_TYPES)
    .optional()
    .describe('For assign / unassign: what kind of item is being filed: events, users (contacts), campaigns, segments, templates, merch or subscribers.'),

  entity_id: z
    .string()
    .regex(idPattern, 'Must be an item ID')
    .optional()
    .describe('For assign / unassign: ID of the item (event_id, contact user_id, campaign_id, segment_id, template id...).'),
};

// ---------------------------------------------------------------------------
// nevent_update_contact
// ---------------------------------------------------------------------------

/** Free-text limits of the personal-data fields (nev-api validates the characters itself). */
export const CONTACT_NAME_MAX = 100;

/**
 * Personal data nev-api's admin edit accepts. Each field is optional: omitted keeps the value,
 * an empty string clears it. Email is the identity key and cannot be edited.
 */
export const PersonalDataSchema = z
  .object({
    name: z.string().max(CONTACT_NAME_MAX).optional().describe('First name: letters and spaces only. "" clears it.'),
    surname1: z.string().max(CONTACT_NAME_MAX).optional().describe('First surname: letters and spaces only. "" clears it.'),
    surname2: z.string().max(CONTACT_NAME_MAX).optional().describe('Second surname: letters and spaces only. "" clears it.'),
    phone: z.string().max(30).optional().describe('Phone in any format that normalizes to E.164 (Spain by default), e.g. "+34600111222". "" clears it.'),
    birth_date: z
      .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'), z.literal('')])
      .optional()
      .describe('Birth date YYYY-MM-DD, not in the future. "" clears it.'),
    gender: z.enum(['male', 'female', '']).optional().describe('"male" or "female". "" clears it.'),
  })
  .strict();

/** One custom-field value to set on a contact. */
export const CustomFieldValueSchema = z
  .object({
    property_definition_id: z
      .string()
      .regex(idPattern, 'Must be a custom field definition ID')
      .describe('Custom field definition ID (the `id` of a field from nevent_list_custom_fields, view definitions).'),
    value: z
      .string()
      .max(500)
      .describe('The value as text, in the format of the field type (number, ISO date, true/false). "" clears the field.'),
  })
  .strict();

export const CUSTOM_FIELDS_MAX_PER_CALL = 20;

/**
 * Consent channels an admin can change. Every channel can only be switched OFF (disable-only, product decision 2026-12-03):
 * the MCP never grants or re-enables marketing consent, the fan does it themselves. SMS and WhatsApp are also disable-only in nev-api.
 */
export const CommunicationPreferencesSchema = z
  .object({
    email: z.literal(false).optional().describe('Marketing e-mail consent. Only false (disable) is allowed: re-enabling is done by the contact themselves.'),
    push: z.literal(false).optional().describe('Push notification consent. Only false (disable) is allowed: re-enabling is done by the contact themselves.'),
    sms: z.literal(false).optional().describe('SMS consent. Only false (disable) is allowed: re-enabling needs the contact\'s own action.'),
    whatsapp: z.literal(false).optional().describe('WhatsApp opt-in. Only false (disable) is allowed: re-enabling needs the contact\'s own consent.'),
  })
  .strict();

/**
 * Input schema for `nevent_update_contact`.
 */
export const UpdateContactSchema = {
  user_id: contactId,

  personal_data: PersonalDataSchema.optional().describe(
    'Basic data to change (name, surnames, phone, birth date, gender). Only the fields you send change. Email cannot be edited.'
  ),

  custom_fields: z
    .array(CustomFieldValueSchema)
    .min(1)
    .max(CUSTOM_FIELDS_MAX_PER_CALL)
    .optional()
    .describe(`Custom field values to set (up to ${CUSTOM_FIELDS_MAX_PER_CALL}). Validated against each field's type by nev-api.`),

  communication_preferences: CommunicationPreferencesSchema.optional().describe(
    'Consent changes per channel. These are legal consents of the contact: only change them when the contact asked (or a documented legal basis exists) and set confirmed=true.'
  ),

  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true when communication_preferences is sent, or when any personal data field is cleared with "". ' +
      'Set it only after the user has explicitly agreed to that exact change for that contact. Without it nothing is changed.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_manage_segment (WRITE) and nevent_segment_analysis (READ)
// ---------------------------------------------------------------------------

export const SEGMENT_ACTIONS = ['clone', 'refresh'] as const;
export type SegmentAction = (typeof SEGMENT_ACTIONS)[number];

export const SEGMENT_NAME_MAX = 100;

/**
 * Input schema for `nevent_manage_segment`.
 */
export const ManageSegmentSchema = {
  action: z
    .enum(SEGMENT_ACTIONS)
    .describe(
      'clone: create a copy of a segment under a new name (needs name; nothing is sent). ' +
      'refresh: recalculate the analytics data a segment depends on, so its counts are up to date (changes no contact and sends nothing).'
    ),
  segment_id: segmentIdParam,
  name: z.string().trim().min(1).max(SEGMENT_NAME_MAX).optional().describe('Only for clone: name of the copy (max 100 characters, unique among segments).'),
  label: z.string().trim().min(1).max(100).optional().describe('Only for clone: optional label (folder) for the copy.'),
  description: z.string().trim().min(1).max(500).optional().describe('Only for clone: optional description of the copy.'),
};

export const SEGMENT_ANALYSIS_VIEWS = ['overlap', 'usage'] as const;
export type SegmentAnalysisView = (typeof SEGMENT_ANALYSIS_VIEWS)[number];

/**
 * Input schema for `nevent_segment_analysis`.
 */
export const SegmentAnalysisSchema = {
  view: z
    .enum(SEGMENT_ANALYSIS_VIEWS)
    .describe(
      'overlap: rough ESTIMATE of how much TWO segments share (needs segment_id and other_segment_id), computed on the first 100 contacts of each segment only, not on the whole audience. ' +
      'usage: which campaigns use ONE segment (needs segment_id), and how many are active, before changing or archiving it.'
    ),
  segment_id: segmentIdParam,
  other_segment_id: z
    .string()
    .regex(idPattern, 'Must be a segment ID')
    .optional()
    .describe('Only for overlap: the second segment to compare with.'),
};

// ---------------------------------------------------------------------------
// nevent_import_status
// ---------------------------------------------------------------------------

export const IMPORT_STATUS_VIEWS = ['history', 'status'] as const;
export type ImportStatusView = (typeof IMPORT_STATUS_VIEWS)[number];

export const IMPORT_HISTORY_DEFAULT_SIZE = 10;
export const IMPORT_HISTORY_MAX_SIZE = 25;

/**
 * Input schema for `nevent_import_status`.
 */
export const ImportStatusSchema = {
  view: z
    .enum(IMPORT_STATUS_VIEWS)
    .optional()
    .describe(
      'history (default): contact imports of the last 10 days, newest first, with accepted / rejected counts, state, why rows were rejected and the sync status. ' +
      'status: live state and counters of ONE import (needs job_id from history).'
    ),
  job_id: z.string().regex(idPattern, 'Must be an import job ID').optional().describe('Only for view "status": the import job ID (the `id` of a history row).'),
  page: z.number().int().min(0).max(1000).optional().describe('Only for view "history": page number, from 0.'),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(IMPORT_HISTORY_MAX_SIZE)
    .optional()
    .describe(`Only for view "history": imports per page (default ${IMPORT_HISTORY_DEFAULT_SIZE}, max ${IMPORT_HISTORY_MAX_SIZE}).`),
};
