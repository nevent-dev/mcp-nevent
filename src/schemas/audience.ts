/**
 * Zod validation schemas for the audience read tools.
 *
 *  1. nevent_audience_reach      — nev-data-api POST /segments/audience-preview
 *  2. nevent_list_custom_fields  — nev-api GET /properties, nev-data-api GET /custom-fields/properties[/{name}]
 *  3. nevent_list_labels         — nev-api GET /labels[/{id}/users|events|campaigns|segments]
 *
 * @module schemas/audience
 */

import { z } from 'zod';
import { SegmentDefinitionSchema } from './analytics.js';

// ---------------------------------------------------------------------------
// nevent_audience_reach
// ---------------------------------------------------------------------------

export const AUDIENCE_CHANNELS = ['EMAIL', 'SMS', 'PUSH'] as const;
export const AUDIENCE_MAX_DEFINITIONS = 20;

/**
 * Input schema for `nevent_audience_reach`.
 *
 * At least one of segment_ids / definitions; together they may not exceed 20 definitions.
 */
export const AudienceReachSchema = {
  segment_ids: z
    .array(z.string().regex(/^[a-f0-9]{24}$/i, 'Must be a 24-character hex segment ID'))
    .min(1)
    .max(AUDIENCE_MAX_DEFINITIONS)
    .optional()
    .describe('Saved segments to combine (UNION: a contact in several counts once). Get ids from nevent_list_segments.'),

  definitions: z
    .array(SegmentDefinitionSchema)
    .min(1)
    .max(AUDIENCE_MAX_DEFINITIONS)
    .optional()
    .describe(
      'Segment definitions to combine, same shape as nevent_segment_preview (criteria in a stanza are OR, stanzas are AND). ' +
      'Use it for an audience that is not saved yet. segment_ids + definitions together: at most 20.'
    ),

  channels: z
    .array(z.enum(AUDIENCE_CHANNELS))
    .min(1)
    .max(AUDIENCE_CHANNELS.length)
    .optional()
    .describe('Channels to check contactability on. Default all three: EMAIL, SMS, PUSH.'),

  consent_mode: z
    .enum(['MARKETING', 'TRANSACTIONAL'])
    .optional()
    .describe('MARKETING (default): only contacts who accept marketing. TRANSACTIONAL: contacts reachable for service messages.'),
};

// ---------------------------------------------------------------------------
// nevent_list_custom_fields
// ---------------------------------------------------------------------------

export const CUSTOM_FIELD_VIEWS = ['definitions', 'usage', 'values'] as const;
export type CustomFieldView = (typeof CUSTOM_FIELD_VIEWS)[number];

/**
 * Input schema for `nevent_list_custom_fields`.
 */
export const ListCustomFieldsSchema = {
  view: z
    .enum(CUSTOM_FIELD_VIEWS)
    .optional()
    .describe(
      'definitions (default): the custom fields the organization defined (name, type, validators). ' +
      'usage: the custom fields that actually hold data, with how many contacts have each. ' +
      'values: sample values of ONE field (needs property_name).'
    ),

  property_name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^(?!\.+$)[^/?#\\]+$/, 'Must be a field name (property_name) without slashes, not made only of dots')
    .optional()
    .describe('values only: the field\'s property_name, as listed by view=usage or definitions (the same name a segment criterion user_custom_field takes in filters.property_name).'),

  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('values only: how many sample values (1-50). Default 10.'),
};

// ---------------------------------------------------------------------------
// nevent_list_labels
// ---------------------------------------------------------------------------

export const LABEL_VIEWS = ['list', 'users', 'events', 'campaigns', 'segments'] as const;
export type LabelView = (typeof LABEL_VIEWS)[number];

export const LABELS_DEFAULT_SIZE = 20;
export const LABELS_MAX_SIZE = 50;

/**
 * Input schema for `nevent_list_labels`.
 */
export const ListLabelsSchema = {
  view: z
    .enum(LABEL_VIEWS)
    .optional()
    .describe(
      'list (default): the labels (folders) of the organization. ' +
      'users / events / campaigns / segments: what is filed under ONE label (needs label_id).'
    ),

  label_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a label ID')
    .optional()
    .describe('users / events / campaigns / segments: the label to open. Get it from view=list.'),

  search: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('list only: filter labels by name (ignores case).'),

  tenant_only: z
    .boolean()
    .optional()
    .describe('list only: true keeps only labels of the active organization (default also includes labels of its parent organizations).'),

  page: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Zero-based page (list, users, events, campaigns). Default 0.'),

  page_size: z
    .number()
    .int()
    .min(1)
    .max(LABELS_MAX_SIZE)
    .optional()
    .describe(`Rows per page (1-${LABELS_MAX_SIZE}). Default ${LABELS_DEFAULT_SIZE}. users returns names and emails.`),
};
