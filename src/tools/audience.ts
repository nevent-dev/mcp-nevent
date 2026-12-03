/**
 * Audience read tools (READ).
 *
 *  1. nevent_audience_reach     — nev-data-api POST /segments/audience-preview (combined reach and
 *                                 per-channel contactability of segments; sends and saves nothing)
 *  2. nevent_list_custom_fields — nev-api GET /properties, nev-data-api GET /custom-fields/properties[/{name}]
 *  3. nevent_list_labels        — nev-api GET /labels and /labels/{id}/(users|events|campaigns|segments)
 *
 * `/segments/audience-preview` is a read-only estimation (it POSTs because the body is a segment
 * definition), classified READ like `nevent_segment_preview`, and rate-limited by nev-data-api.
 *
 * Labels are called «Carpetas» (folders) in the admin panel (Contenido > Carpetas).
 *
 * @module tools/audience
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import type { SegmentDefinition } from '../types/segmentation.js';
import { ok, err, checkMode } from './helpers.js';
import {
  READ_ONLY_ANNOTATIONS,
  explainError,
  rejectInapplicableParams,
  invalidRequest,
  asRecord,
  asArray,
  pick,
  clip,
  capList,
} from './read-support.js';
import {
  AudienceReachSchema,
  ListCustomFieldsSchema,
  ListLabelsSchema,
  AUDIENCE_CHANNELS,
  AUDIENCE_MAX_DEFINITIONS,
  LABELS_DEFAULT_SIZE,
  type CustomFieldView,
  type LabelView,
} from '../schemas/audience.js';
import { projectCustomFieldValues, CUSTOM_FIELD_SAMPLE_CAP } from './read-projections.js';
import type { NeventErrorEnvelope } from '../types/common.js';

const MAX_CUSTOM_FIELDS = 200;

/** A saved segment that cannot be turned into a definition (never stored one, or an unrecognised shape). */
class SegmentWithoutDefinition extends Error {
  constructor(readonly segmentId: string) {
    super(`Segment ${segmentId} has no usable definition.`);
  }
}

/** The DSL of a saved segment, or throws {@link SegmentWithoutDefinition}. */
function definitionOf(segmentId: string, raw: unknown): SegmentDefinition {
  const definition = asRecord(asRecord(raw)['definition']);
  const stanzas = definition['stanzas'];
  if (!Array.isArray(stanzas) || stanzas.length === 0) throw new SegmentWithoutDefinition(segmentId);
  return definition as unknown as SegmentDefinition;
}

// ---------------------------------------------------------------------------
// Label projections
// ---------------------------------------------------------------------------

const LABEL_VIEW_PARAMS: Record<LabelView, readonly string[]> = {
  list: ['search', 'tenant_only', 'page', 'page_size'],
  users: ['label_id', 'page', 'page_size'],
  events: ['label_id', 'page', 'page_size'],
  campaigns: ['label_id', 'page', 'page_size'],
  segments: ['label_id'],
};

const LABEL_PARAM_NAMES = ['label_id', 'search', 'tenant_only', 'page', 'page_size'] as const;

function projectLabelEvent(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  const venue = asRecord(record['venue']);
  return {
    id: record['id'],
    name: asRecord(record['description'])['name'] ?? record['name'],
    state: record['state'],
    url: record['url'],
    startDate: venue['startDate'] ?? record['startDate'],
  };
}

const CAMPAIGN_FIELDS = ['id', 'name', 'status', 'channel', 'type', 'createdAt', 'scheduledTime', 'sentAt'] as const;
const SEGMENT_FIELDS = ['id', 'name', 'estimatedCount', 'status', 'lastExecutedAt'] as const;
const LABEL_USER_FIELDS = ['id', 'name', 'surname1', 'email', 'phone', 'state'] as const;

/** One page of a label's contents, projected by `project`. */
function labelPage(raw: unknown, project: (row: unknown) => unknown, page: number, size: number): Record<string, unknown> {
  const paged = asRecord(raw);
  return {
    items: asArray(raw).map(project),
    page: typeof paged['number'] === 'number' ? paged['number'] : page,
    page_size: size,
    totalElements: paged['totalElements'],
    totalPages: paged['totalPages'],
  };
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register the 3 audience read tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source and nev-data-api calls).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerAudienceTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_audience_reach
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_audience_reach',
    `How many people a campaign would reach, per channel, before building it. Combines up to ${AUDIENCE_MAX_DEFINITIONS} segments (UNION: a contact in several counts once) — pass saved segment_ids and / or inline definitions (same DSL as nevent_segment_preview) — and reports unique_total, how many are contactable on each channel (eligible: EMAIL / SMS / PUSH) for the consent_mode (MARKETING by default), eligible_any_channel, ineligible_all_channels, email_exclusions (why emails are excluded, e.g. unsubscribed, invalid, bounced) and data_as_of. Nothing is sent or saved. Complements nevent_quote_campaign, which also prices a drafted campaign: use this one when you only have segments, or to compare channels. For the size of one definition with sample contacts use nevent_segment_preview. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: alcance de la audiencia, cuántos reciben, contactables por canal, consentimiento (Audiencia > Segmentos, creación de campaña).`,
    AudienceReachSchema,
    { title: 'Audience reach', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_audience_reach');
      if (denied) return err(denied);

      const ids = params.segment_ids ?? [];
      const inline = (params.definitions ?? []) as SegmentDefinition[];
      if (ids.length + inline.length === 0) {
        return err(invalidRequest('Pass segment_ids and / or definitions (at least one segment).', 'segments_required', 'segment_ids'));
      }
      if (ids.length + inline.length > AUDIENCE_MAX_DEFINITIONS) {
        return err(
          invalidRequest(
            `At most ${AUDIENCE_MAX_DEFINITIONS} segments can be combined (got ${ids.length + inline.length}).`,
            'too_many_segments',
            'segment_ids'
          )
        );
      }

      try {
        const saved = await Promise.all(
          ids.map(async (id) => definitionOf(id, await api.nevApi(`/segments/${encodeURIComponent(id)}`)))
        );
        const channels = params.channels ?? [...AUDIENCE_CHANNELS];
        const consentMode = params.consent_mode ?? 'MARKETING';
        const reach = await dataClient.previewAudience([...saved, ...inline], [...new Set(channels)], consentMode);
        return ok({
          segments_combined: { saved: ids.length, inline: inline.length },
          channels,
          consent_mode: consentMode,
          reach,
        });
      } catch (caught) {
        if (caught instanceof SegmentWithoutDefinition) {
          const envelope: NeventErrorEnvelope = invalidRequest(
            `${caught.message} It may be a legacy segment: read it with nevent_get_segment and pass its criteria as definitions instead.`,
            'segment_without_definition',
            'segment_ids'
          );
          return err(envelope);
        }
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_list_custom_fields
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_list_custom_fields',
    'Custom fields of the active organization — the extra data it keeps on each contact (favourite genre, shirt size…). definitions (default): the fields defined, with name, description, type (TEXT, NUMBER, DATE, BOOLEAN, LIST, SELECT) and validators. usage: the fields that actually hold data, with how many contact records have each. values: sample values of ONE field (property_name; up to ' + CUSTOM_FIELD_SAMPLE_CAP + ' values, each clipped to 80 characters; they are what contacts typed into that admin-defined field, so they can be personal data: share only what the user asked). A property_name from here goes in a segment criterion user_custom_field as filters.property_name (see nevent_segmentation_criteria and nevent_dimension_values). Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: campos personalizados, propiedades de contacto (Ajustes > Campos personalizados).',
    ListCustomFieldsSchema,
    { title: 'List custom fields', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_custom_fields');
      if (denied) return err(denied);

      const view: CustomFieldView = params.view ?? 'definitions';
      const rejected = rejectInapplicableParams(
        params as Record<string, unknown>,
        view,
        { definitions: [], usage: [], values: ['property_name', 'limit'] },
        ['property_name', 'limit']
      );
      if (rejected) return err(rejected);
      if (view === 'values' && params.property_name === undefined) {
        return err(invalidRequest('view "values" needs property_name.', 'property_name_required', 'property_name'));
      }

      try {
        if (view === 'definitions') {
          const raw = await api.nevApi('/properties', { onlyCustomFields: true });
          return ok({
            view,
            fields: capList(asArray(raw), MAX_CUSTOM_FIELDS, (f) => ({
              ...pick(f, ['id', 'name', 'dataType', 'propertyType', 'validators']),
              description: clip(asRecord(f)['description'], 200),
            })),
          });
        }
        if (view === 'usage') {
          const raw = asRecord(await api.dataApi('/custom-fields/properties'));
          return ok({
            view,
            fields: capList(asArray(raw['custom_fields']), MAX_CUSTOM_FIELDS, (f) =>
              pick(f, ['property_name', 'display_name', 'data_type', 'total_records'])
            ),
          });
        }
        const query: ReadParams = {};
        if (params.limit !== undefined) query['limit'] = params.limit;
        const raw = asRecord(
          await api.dataApi(`/custom-fields/properties/${encodeURIComponent(params.property_name as string)}`, query)
        );
        if (raw['field'] === null || raw['field'] === undefined) {
          return err(
            invalidRequest(
              `No custom field named "${params.property_name}" holds data. List the names with view "usage".`,
              'field_not_found',
              'property_name'
            )
          );
        }
        return ok({ view, field: projectCustomFieldValues(raw['field']) });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_list_labels
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_list_labels',
    'Labels of the organization — the tags used to file contacts, events, campaigns and segments (called «Carpetas» / folders in the admin panel). list (default): the labels with id, name (value), colour and description, searchable by name; tenant_only=true hides labels inherited from parent organizations. users / events / campaigns / segments: what is filed under ONE label (needs label_id from the list): users returns names, emails and phones (personal data, keep pages small), campaigns and events return their basics. This tool only reads; to create a label or file / unfile an item use nevent_manage_labels. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: etiquetas, carpetas, tags (Contenido > Carpetas).',
    ListLabelsSchema,
    { title: 'List labels', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_labels');
      if (denied) return err(denied);

      const view: LabelView = params.view ?? 'list';
      const rejected = rejectInapplicableParams(params as Record<string, unknown>, view, LABEL_VIEW_PARAMS, LABEL_PARAM_NAMES);
      if (rejected) return err(rejected);
      if (view !== 'list' && params.label_id === undefined) {
        return err(invalidRequest(`view "${view}" needs label_id: the label to open (see view "list").`, 'label_id_required', 'label_id'));
      }

      const page = params.page ?? 0;
      const size = params.page_size ?? LABELS_DEFAULT_SIZE;
      try {
        if (view === 'list') {
          const query: ReadParams = { page, size };
          if (params.search !== undefined) query['search'] = params.search;
          if (params.tenant_only !== undefined) query['tenantOnly'] = params.tenant_only;
          const raw = await api.nevApi('/labels', query);
          const paged = asRecord(raw);
          return ok({
            view,
            labels: asArray(raw).map((l) => pick(l, ['id', 'value', 'color', 'description'])),
            page: typeof paged['page'] === 'number' ? paged['page'] : page,
            page_size: size,
            totalElements: paged['totalElements'],
            totalPages: paged['totalPages'],
          });
        }

        const base = `/labels/${encodeURIComponent(params.label_id as string)}`;
        switch (view) {
          case 'users':
            return ok({ view, label_id: params.label_id, ...labelPage(await api.nevApi(`${base}/users`, { page, size }), (u) => pick(u, LABEL_USER_FIELDS), page, size) });
          case 'events':
            return ok({ view, label_id: params.label_id, ...labelPage(await api.nevApi(`${base}/events`, { page, size }), projectLabelEvent, page, size) });
          case 'campaigns':
            return ok({ view, label_id: params.label_id, ...labelPage(await api.nevApi(`${base}/campaigns`, { page, size }), (c) => pick(c, CAMPAIGN_FIELDS), page, size) });
          default:
            return ok({
              view,
              label_id: params.label_id,
              segments: capList(asArray(await api.nevApi(`${base}/segments`)), 100, (s) => pick(s, SEGMENT_FIELDS)),
            });
        }
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
