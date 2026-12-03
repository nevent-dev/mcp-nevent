/**
 * Audience actions (coverage phase 2): labels, contact edits, segment maintenance.
 *
 *  1. nevent_manage_labels  — create / assign / unassign (WRITE)
 *  2. nevent_update_contact — personal data, custom fields, consents of ONE contact (WRITE)
 *  3. nevent_manage_segment — clone / refresh a segment (WRITE)
 *
 * ## Endpoints (nev-api, verified on origin/development)
 *
 * | tool             | endpoint                                                        | roles                    |
 * |------------------|-----------------------------------------------------------------|--------------------------|
 * | manage_labels    | POST /labels; POST /labels/assign/{type}:::{id}; DELETE /labels/assign/{type}:::{id}/{labelId} | ADMIN, OWNER, SUPERADMIN (LabelFacade) |
 * | update_contact   | PATCH /users/{id}/admin/personal-data; PUT .../admin/custom-fields; PUT .../admin/communication-preferences | ADMIN, OWNER, SUPERADMIN |
 * | manage_segment   | POST /segments/{id}/clone (ADMIN...); POST /segments/{id}/refresh | clone: ADMIN, OWNER, SUPERADMIN; refresh: any authenticated user (no @PreAuthorize in nev-api) |
 *
 * The paths of the contact edits differ from the coverage-gap doc: they live under `/admin/` of
 * the user (`/users/{id}/admin/custom-fields`, `/users/{id}/admin/communication-preferences`).
 *
 * ## Tenant isolation
 *
 * The tenant comes from the JWT. The contact edits require the contact to be a member of a
 * tenant the admin's organization reaches (404 otherwise); label assignment to users goes through
 * `requireFanInScope`; segments are looked up by id AND tenant.
 *
 * ## Personal data
 *
 * `nevent_update_contact` takes names, a phone, a birth date and consents. The audit log
 * (`redactSensitiveFields`) stores `personal_data` and `custom_fields` as `[REDACTED]`; the
 * response of the tool never echoes the values; the structured audit line carries ids and the
 * names of the sections changed.
 *
 * @module tools/audience-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asRecord, asArray, pick } from './read-support.js';
import { writeAnnotations, confirmationRequired, projectSegment, auditAction } from './ops-support.js';
import {
  ManageLabelsSchema,
  UpdateContactSchema,
  ManageSegmentSchema,
  type LabelAction,
  type SegmentAction,
} from '../schemas/audience-ops.js';
import type { NeventErrorEnvelope } from '../types/common.js';

// ---------------------------------------------------------------------------
// nevent_manage_labels
// ---------------------------------------------------------------------------

/** What each label action needs, so a missing param is named instead of failing in nev-api. */
const LABEL_REQUIRED: Readonly<Record<LabelAction, readonly string[]>> = {
  create: ['value'],
  assign: ['label_id', 'entity_type', 'entity_id'],
  unassign: ['label_id', 'entity_type', 'entity_id'],
};
const LABEL_PARAM_NAMES = ['value', 'label_id', 'entity_type', 'entity_id'] as const;

/** Params that do not belong to the action. */
function labelParamProblem(params: Record<string, unknown>, action: LabelAction): NeventErrorEnvelope | null {
  const required = LABEL_REQUIRED[action];
  for (const name of required) {
    if (params[name] === undefined) {
      return invalidRequest(`Action "${action}" needs ${required.join(', ')}; "${name}" is missing.`, 'param_required', name);
    }
  }
  for (const name of LABEL_PARAM_NAMES) {
    if (params[name] !== undefined && !required.includes(name)) {
      return invalidRequest(`"${name}" does not apply to action "${action}". Needed: ${required.join(', ')}.`, 'param_not_applicable', name);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// nevent_update_contact
// ---------------------------------------------------------------------------

/** Names of the sections of `nevent_update_contact`, in the order they are applied. */
type ContactSection = 'personal_data' | 'custom_fields' | 'communication_preferences';

interface PersonalDataInput {
  name?: string | undefined;
  surname1?: string | undefined;
  surname2?: string | undefined;
  phone?: string | undefined;
  birth_date?: string | undefined;
  gender?: string | undefined;
}

/** Map the snake_case personal data to nev-api's `AdminUpdateFanPersonalDataRequest`; only the fields sent. */
function personalDataBody(input: PersonalDataInput): Record<string, string> {
  const body: Record<string, string> = {};
  if (input.name !== undefined) body['name'] = input.name;
  if (input.surname1 !== undefined) body['surname1'] = input.surname1;
  if (input.surname2 !== undefined) body['surname2'] = input.surname2;
  if (input.phone !== undefined) body['phone'] = input.phone;
  if (input.birth_date !== undefined) body['birthDate'] = input.birth_date;
  if (input.gender !== undefined) body['genre'] = input.gender;
  return body;
}

/** A value that clears the field: empty or only whitespace (nev-api trims it, so `" "` clears like `""`). */
function isClearing(value: string): boolean {
  return value.trim() === '';
}

/** `true` when any personal-data field is sent empty or whitespace-only (nev-api clears the value). */
function clearsPersonalData(input: PersonalDataInput): boolean {
  return Object.values(personalDataBody(input)).some(isClearing);
}

/** Plain-language list of what a confirmed `nevent_update_contact` call would change (no values). */
function describeContactChange(
  fields: string[],
  customFieldCount: number,
  prefs: Record<string, boolean | undefined> | undefined
): string {
  const parts: string[] = [];
  if (fields.length > 0) parts.push(`personal data fields (${fields.join(', ')})`);
  if (customFieldCount > 0) parts.push(`${customFieldCount} custom field value(s)`);
  if (prefs) {
    const changes = Object.entries(prefs)
      .filter(([, value]) => value !== undefined)
      .map(([channel, value]) => `${channel} consent ${value ? 'ENABLED' : 'DISABLED'}`);
    parts.push(`communication consents (${changes.join(', ')})`);
  }
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Register the 3 audience action tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerAudienceOpsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_manage_labels
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_manage_labels',
    'Create labels and file items under them, or take them out. create: a new label (value). assign: file ONE item (event, contact, campaign, segment, template, merch item or newsletter subscriber) under a label (label_id, entity_type, entity_id). unassign: take that item out of the label; neither the label nor the item is deleted. One item per call. Get label ids from nevent_list_labels and item ids from the matching list tool (nevent_list_events, nevent_search_contacts, nevent_list_campaigns, nevent_list_segments). Assigning a label to a contact is how a tag like "VIP" gets onto the contact\'s record, which segments can then filter on. Scoped to the active tenant by the session JWT; a label or item of another organization answers not found. Requires the Admin or Owner role. Also known as: etiquetas, carpetas, tags: crear etiqueta, etiquetar, quitar etiqueta (Contenido > Carpetas).',
    ManageLabelsSchema,
    writeAnnotations('Manage labels (create, assign, unassign)', { destructive: true, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_manage_labels');
      if (denied) return err(denied);

      const problem = labelParamProblem(params as Record<string, unknown>, params.action);
      if (problem) return err(problem);

      try {
        if (params.action === 'create') {
          const created = (await api.nevApi('POST', '/labels', { value: params.value })).data;
          auditAction('nevent_manage_labels', { action: 'create', labelId: asRecord(created)['id'] });
          return ok({ action: 'create', done: true, label: pick(created, ['id', 'value', 'color', 'description']) });
        }

        // nev-api addresses an item as {entity_type}:::{id}
        const entity = `${params.entity_type}:::${encodeURIComponent(params.entity_id as string)}`;
        const label = encodeURIComponent(params.label_id as string);
        if (params.action === 'assign') {
          await api.nevApi('POST', `/labels/assign/${entity}`, { labelId: params.label_id });
        } else {
          await api.nevApi('DELETE', `/labels/assign/${entity}/${label}`);
        }
        auditAction('nevent_manage_labels', {
          action: params.action,
          labelId: params.label_id,
          entityType: params.entity_type,
          entityId: params.entity_id,
        });
        return ok({
          action: params.action,
          done: true,
          label_id: params.label_id,
          entity_type: params.entity_type,
          entity_id: params.entity_id,
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_update_contact
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_update_contact',
    'Edit ONE contact (fan) as an administrator: personal_data (name, surnames, phone, birth date, gender; only the fields you send change, "" clears one; the e-mail cannot be edited), custom_fields (values of the organization\'s custom fields, by property_definition_id from nevent_list_custom_fields) and communication_preferences (marketing consents per channel: e-mail, push, SMS and WhatsApp can only be DISABLED (false); this connector never grants or re-enables consent, the contact does that themselves). Consents are legal records of the contact: withdraw them only when the contact asked or a documented legal basis exists, and always with confirmed=true after the user explicitly agreed to that exact change; clearing a personal data field also needs confirmed=true. Every edit is audit-logged in Nevent and marked as a manual edit, so an automatic import will not overwrite it silently. The values you send are not echoed back and are not kept in this connector\'s logs. If one section fails, the ones already applied are named in the error. Scoped to the active tenant by the session JWT; a contact of an organization the user cannot reach answers not found. Requires the Admin or Owner role. Also known as: editar contacto / fan, modificar datos personales, consentimientos, baja de email, no molestar, campos personalizados (Audiencia > Fans > ficha del fan).',
    UpdateContactSchema,
    writeAnnotations('Update contact', { destructive: true, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_update_contact');
      if (denied) return err(denied);

      const personal = params.personal_data;
      const personalBody = personal ? personalDataBody(personal) : {};
      if (personal && Object.keys(personalBody).length === 0) {
        return err(invalidRequest('personal_data has no field: send at least one, or omit it.', 'empty_personal_data', 'personal_data'));
      }
      const prefs = params.communication_preferences;
      const prefsBody: Record<string, boolean> = {};
      if (prefs?.email !== undefined) prefsBody['email'] = prefs.email;
      if (prefs?.push !== undefined) prefsBody['push'] = prefs.push;
      if (prefs?.sms !== undefined) prefsBody['sms'] = prefs.sms;
      if (prefs?.whatsapp !== undefined) prefsBody['whatsappOptedIn'] = prefs.whatsapp;
      if (prefs && Object.keys(prefsBody).length === 0) {
        return err(invalidRequest('communication_preferences has no channel: send at least one, or omit it.', 'empty_preferences', 'communication_preferences'));
      }
      const customFields = params.custom_fields;

      const sections: ContactSection[] = [];
      if (personal) sections.push('personal_data');
      if (customFields) sections.push('custom_fields');
      if (prefs) sections.push('communication_preferences');
      if (sections.length === 0) {
        return err(invalidRequest('Nothing to change: send personal_data, custom_fields or communication_preferences.', 'nothing_to_update'));
      }

      const clears = (personal ? clearsPersonalData(personal) : false) || (customFields?.some((f) => isClearing(f.value)) ?? false);
      if ((prefs !== undefined || clears) && params.confirmed !== true) {
        return err(
          confirmationRequired(
            'confirmed',
            'update_contact',
            `this changes ${describeContactChange(Object.keys(personalBody), customFields?.length ?? 0, prefs ? { email: prefs.email, push: prefs.push, sms: prefs.sms, whatsapp: prefs.whatsapp } : undefined)} of contact ${params.user_id}` +
              `${clears ? ' and CLEARS at least one value, which cannot be undone' : ''}` +
              `${prefs ? '. Consents are legal records of the contact' : ''}.`
          )
        );
      }

      const id = encodeURIComponent(params.user_id);
      const applied: ContactSection[] = [];
      try {
        if (personal) {
          await api.nevApi('PATCH', `/users/${id}/admin/personal-data`, personalBody);
          applied.push('personal_data');
        }
        if (customFields) {
          await api.nevApi('PUT', `/users/${id}/admin/custom-fields`, {
            customFields: customFields.map((f) => ({ propertyDefinitionId: f.property_definition_id, rawValue: f.value })),
          });
          applied.push('custom_fields');
        }
        if (prefs) {
          await api.nevApi('PUT', `/users/${id}/admin/communication-preferences`, prefsBody);
          applied.push('communication_preferences');
        }
      } catch (caught) {
        const envelope = explainError(caught);
        const pending = sections.filter((s) => !applied.includes(s));
        return err({
          error: {
            ...envelope.error,
            message:
              `${envelope.error.message} ` +
              (applied.length > 0
                ? `Already applied before this failure: ${applied.join(', ')}. Not applied: ${pending.join(', ')}.`
                : `Nothing was applied (failed section: ${pending[0]}).`),
          },
        });
      }

      auditAction('nevent_update_contact', { userId: params.user_id, sections: applied });
      return ok({ done: true, user_id: params.user_id, applied });
    }
  );

  // -------------------------------------------------------------------------
  // nevent_manage_segment
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_manage_segment',
    'Maintain an existing saved segment (to create or edit one use nevent_create_segment / nevent_update_segment; to only read use nevent_get_segment). clone: create a copy under a new name (name required; optional label and description); nothing is sent. refresh: recalculate the analytics data the segment depends on so its counts and members are up to date; it changes no contact and sends nothing, but it triggers a heavy recalculation, so do it once and wait before asking again. To compare segments or see which campaigns use one use nevent_segment_analysis. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: duplicar / clonar segmento, actualizar / recalcular segmento (Audiencia > Segmentos).',
    ManageSegmentSchema,
    writeAnnotations('Manage segment (clone, refresh)', { destructive: false, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_manage_segment');
      if (denied) return err(denied);

      const action: SegmentAction = params.action;
      if (action === 'clone' && params.name === undefined) {
        return err(invalidRequest('Action "clone" needs name: the name of the copy.', 'name_required', 'name'));
      }
      if (action === 'refresh') {
        for (const stray of ['name', 'label', 'description'] as const) {
          if (params[stray] !== undefined) {
            return err(invalidRequest(`"${stray}" only applies to action "clone".`, 'param_not_applicable', stray));
          }
        }
      }

      const id = encodeURIComponent(params.segment_id);
      try {
        if (action === 'clone') {
          const body: Record<string, string> = { name: params.name as string };
          if (params.label !== undefined) body['label'] = params.label;
          if (params.description !== undefined) body['description'] = params.description;
          const created = (await api.nevApi('POST', `/segments/${id}/clone`, body)).data;
          auditAction('nevent_manage_segment', { action, segmentId: params.segment_id, newSegmentId: asRecord(created)['id'] });
          return ok({ action, done: true, segment: projectSegment(created) });
        }
        const refreshed = asRecord((await api.nevApi('POST', `/segments/${id}/refresh`)).data);
        auditAction('nevent_manage_segment', { action, segmentId: params.segment_id });
        return ok({
          action,
          done: true,
          segment_id: params.segment_id,
          message: refreshed['message'],
          tables_refreshed: asArray(refreshed['tables']).length,
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
