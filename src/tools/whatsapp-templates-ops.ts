/**
 * WhatsApp template actions (coverage phase 3).
 *
 *  1. nevent_manage_whatsapp_template — WRITE: create, edit or delete a DRAFT / REJECTED template (nothing reaches Meta)
 *  2. nevent_submit_whatsapp_template — DELETE class: send a DRAFT template to Meta for review (mandatory confirmation)
 *
 * Reading templates and what WhatsApp costs is `nevent_list_whatsapp_templates` (whatsapp-templates-read.ts).
 *
 * ## Why submit is its own tool
 *
 * A tool has ONE operation class. Creating, editing and deleting a local draft is WRITE (STANDARD mode
 * and up); handing the template to Meta is not undoable (a PENDING / APPROVED template cannot be edited
 * or deleted here) and starts the billing relationship with Meta, so it is DELETE class (FULL mode only).
 * Splitting them keeps the draft tool available where submitting is not.
 *
 * ## Endpoints (nev-api WhatsAppTemplateController, verified on origin/development)
 *
 * | tool / action   | endpoint                                      | role check / notes |
 * |-----------------|-----------------------------------------------|--------------------|
 * | create          | POST /admin/whatsapp/templates                | class-level ADMIN / OWNER / SUPERADMIN; tenant from the JWT; creates a DRAFT; name unique per language |
 * | update          | PUT /admin/whatsapp/templates/{id}            | same; DRAFT only (400 otherwise); REPLACES body, header, footer and buttons, so the tool merges the unchanged ones from the current template |
 * | delete          | DELETE /admin/whatsapp/templates/{id}         | same; DRAFT or REJECTED only (400 otherwise); 204; a local record only |
 * | submit          | POST /admin/whatsapp/templates/{id}/submit    | same; DRAFT only (409 `whatsapp_template_not_submittable`); 422 `whatsapp_template_invalid` with violations, 409 `whatsapp_not_configured`, 400 `meta_template_rejected`; template becomes PENDING |
 *
 * Not exposed: CAROUSEL templates, media headers (they need an upload), AUTHENTICATION templates, the
 * pending-changes / edit-and-resubmit flow of APPROVED templates, clone and the Meta sync.
 *
 * @module tools/whatsapp-templates-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asRecord, asArray } from './read-support.js';
import { writeAnnotations, confirmationRequired, auditAction, unknownOutcomeError } from './ops-support.js';
import { evaluateConfirmation, fingerprint } from './confirmation-token.js';
import { projectTemplateDetail } from './channel-projections.js';
import {
  ManageWhatsAppTemplateSchema,
  SubmitWhatsAppTemplateSchema,
  WHATSAPP_BODY_MAX,
  type WhatsAppManageAction,
} from '../schemas/whatsapp.js';
import type { NeventErrorEnvelope } from '../types/common.js';

type Params = Record<string, unknown>;

/** Longest template text shown in full in a confirmation (the body limit of Meta). */
const CONFIRMATION_TEXT_MAX = WHATSAPP_BODY_MAX;

/** States in which a template can be deleted. */
const DELETABLE_STATES = new Set(['DRAFT', 'REJECTED']);

const BASE = '/admin/whatsapp/templates';

/** Names of the `{{variables}}` in a text (the part before any `|filter`), in order of appearance. */
export function templateVariables(...texts: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(/\{\{([^}]+)\}\}/g)) {
      const raw = match[1]!.trim();
      seen.add((raw.includes('|') ? raw.slice(0, raw.indexOf('|')) : raw).trim());
    }
  }
  return [...seen];
}

/** Buttons as the API takes them. */
function toApiButtons(buttons: ReadonlyArray<{ type: string; text: string; url?: string | undefined; phone_number?: string | undefined }>): Array<Record<string, unknown>> {
  return buttons.map((b) => ({
    type: b.type,
    text: b.text,
    ...(b.url !== undefined ? { url: b.url } : {}),
    ...(b.phone_number !== undefined ? { phoneNumber: b.phone_number } : {}),
  }));
}

/** Buttons read back from a template, in the shape the update endpoint takes (it replaces them). */
function existingButtons(template: Record<string, unknown>): Array<Record<string, unknown>> {
  return asArray(template['buttons']).map((raw) => {
    const b = asRecord(raw);
    return {
      type: b['type'],
      text: b['text'],
      ...(b['url'] !== undefined && b['url'] !== null ? { url: b['url'] } : {}),
      ...(b['phoneNumber'] !== undefined && b['phoneNumber'] !== null ? { phoneNumber: b['phoneNumber'] } : {}),
      ...(b['payload'] !== undefined && b['payload'] !== null ? { payload: b['payload'] } : {}),
      ...(b['exampleCode'] !== undefined && b['exampleCode'] !== null ? { exampleCode: b['exampleCode'] } : {}),
    };
  });
}

/** Button kinds this connector can write back unchanged; any other kind makes an update that does not resend the buttons unsafe. */
const CARRIED_BUTTON_TYPES = new Set(['QUICK_REPLY', 'URL', 'PHONE_NUMBER']);

/** Variables of the text that have no example value (Nevent fills a generic one for those, which Meta reviews less kindly). */
function missingExamples(variables: string[], examples: Record<string, unknown> | undefined): string[] {
  return variables.filter((v) => examples?.[v] === undefined || examples[v] === '');
}

/** Params that make no sense for the chosen action. */
function misplaced(params: Params, action: WhatsAppManageAction): NeventErrorEnvelope | null {
  const only: Record<WhatsAppManageAction, readonly string[]> = {
    create: ['template_name', 'language', 'category', 'body_text', 'header_text', 'footer_text', 'variable_examples', 'buttons'],
    update: ['template_id', 'body_text', 'header_text', 'footer_text', 'variable_examples', 'buttons'],
    delete: ['template_id', 'confirmed'],
  };
  const all = ['template_id', 'template_name', 'language', 'category', 'body_text', 'header_text', 'footer_text', 'variable_examples', 'buttons', 'confirmed'];
  for (const name of all) {
    if (params[name] === undefined || only[action].includes(name)) continue;
    if (name === 'confirmed' && params[name] === false) continue;
    if (name === 'confirmed' && action !== 'delete') {
      return invalidRequest('"confirmed" only applies to action "delete" here; submitting to Meta is nevent_submit_whatsapp_template.', 'param_not_applicable', name);
    }
    if (['template_name', 'language', 'category'].includes(name) && action === 'update') {
      return invalidRequest(`"${name}" cannot be changed once the template exists: create a new template instead.`, 'param_not_applicable', name);
    }
    return invalidRequest(`"${name}" does not apply to action "${action}".`, 'param_not_applicable', name);
  }
  return null;
}

/** Fields shown to the user before they agree to send or delete a template. */
function templatePreview(template: Record<string, unknown>): Record<string, unknown> {
  return {
    id: template['id'],
    name: template['templateName'],
    language: template['language'],
    category: template['category'],
    status: template['status'],
    ...(typeof template['headerText'] === 'string' && template['headerText'] !== '' ? { header: template['headerText'] } : {}),
    text: template['bodyText'],
    ...(typeof template['footerText'] === 'string' && template['footerText'] !== '' ? { footer: template['footerText'] } : {}),
    ...(asArray(template['buttons']).length > 0
      ? { buttons: asArray(template['buttons']).slice(0, 10).map((b) => `${String(asRecord(b)['type'])}: ${String(asRecord(b)['text'] ?? '')}${asRecord(b)['url'] ? ` -> ${String(asRecord(b)['url'])}` : ''}`) }
      : {}),
  };
}

/**
 * Register the two WhatsApp template action tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerWhatsAppTemplateOpsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_manage_whatsapp_template
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_manage_whatsapp_template',
    'Create, edit or delete a WhatsApp message template while it is still a draft: nothing is sent to Meta or to anyone. create: a new DRAFT (template_name, language, category MARKETING or UTILITY, body_text, optional text header, footer, {{variables}} with variable_examples, and QUICK_REPLY / URL / PHONE_NUMBER buttons). update: change a DRAFT (only the fields you send change). delete: remove a DRAFT or REJECTED template for good; it needs confirmed=true after the user agreed to delete that named template (the first call without it deletes nothing and returns the template). A template only works in campaigns once it is sent to Meta (nevent_submit_whatsapp_template) and APPROVED, and an APPROVED or PENDING template can no longer be edited or deleted here. Not available here (use the admin panel): carousel templates, image / video / document headers, authentication (OTP) templates and edits of approved templates. Write the text as a message the organizer is happy to see sent to attendees; use made-up example values. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: plantillas de WhatsApp, crear plantilla, editar borrador de plantilla, borrar plantilla (Comunicaciones > WhatsApp > Plantillas).',
    ManageWhatsAppTemplateSchema,
    writeAnnotations('Manage WhatsApp template', { destructive: true, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_manage_whatsapp_template');
      if (denied) return err(denied);

      const action: WhatsAppManageAction = params.action;
      const wrong = misplaced(params as Params, action);
      if (wrong) return err(wrong);

      try {
        if (action === 'create') return await createTemplate(api, params);
        if (params.template_id === undefined) {
          return err(invalidRequest(`Action "${action}" needs template_id (from nevent_list_whatsapp_templates).`, 'template_id_required', 'template_id'));
        }
        if (action === 'update' && [params.body_text, params.header_text, params.footer_text, params.variable_examples, params.buttons].every((v) => v === undefined)) {
          return err(invalidRequest('Nothing to change: send body_text, header_text, footer_text, variable_examples or buttons.', 'nothing_to_update'));
        }
        const id = encodeURIComponent(params.template_id);
        const existing = asRecord(await api.nevApiGet(`${BASE}/${id}`));
        if (action === 'delete') return await deleteTemplate(api, id, params.template_id, existing, params.confirmed === true);
        return await updateTemplate(api, id, params, existing);
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_submit_whatsapp_template
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_submit_whatsapp_template',
    'Send a DRAFT WhatsApp template to Meta for review. This hands the text to Meta: from then on the template is PENDING and can no longer be edited or deleted from here; Meta answers (usually within minutes to a day) with APPROVED or REJECTED, and only an APPROVED template can be used in a WhatsApp campaign. Every message later sent with it is billed by Meta per message (MARKETING templates cost the most). It is a two-step send: FIRST call without confirmed (sends nothing; returns the template text, category, what happens and a confirmation_token), show that to the user, and only after they explicitly agree to send THAT named template to Meta call again with the same template_id, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the template changed in between; a confirmed call without a token never sends). If the request times out the outcome is UNKNOWN: check nevent_list_whatsapp_templates view get (PENDING means it went through) before retrying, never retry blindly. Only DRAFT templates can be sent, and the organization needs WhatsApp connected. Check the answer later with nevent_list_whatsapp_templates view get. Create or edit the draft first with nevent_manage_whatsapp_template. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: enviar plantilla a Meta, solicitar aprobación de plantilla, enviar a revisión (Comunicaciones > WhatsApp > Plantillas).',
    SubmitWhatsAppTemplateSchema,
    writeAnnotations('Submit WhatsApp template to Meta', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_submit_whatsapp_template');
      if (denied) return err(denied);

      const id = encodeURIComponent(params.template_id);
      try {
        const template = asRecord(await api.nevApiGet(`${BASE}/${id}`));
        const status = typeof template['status'] === 'string' ? template['status'] : undefined;
        if (status !== 'DRAFT') {
          return err(invalidRequest(`Only a DRAFT template can be sent to Meta; this one is ${status ?? 'in an unknown state'}.`, 'template_not_submittable', 'template_id'));
        }
        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_submit_whatsapp_template',
          params: { template_id: params.template_id },
          // What Meta would receive: the text, header, footer, buttons and examples, and the record's own version stamp.
          facts: { template: fingerprint({ preview: templatePreview(template), examples: template['variableExamples'], stamp: template['version'] ?? template['modifiedAt'] ?? template['updatedAt'] ?? null }) },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'submit_whatsapp_template',
              'the template is SENT TO META for review. It becomes PENDING and can no longer be edited or deleted from here; if Meta approves it, it can be used in WhatsApp campaigns, and every message sent with it is billed by Meta per message (a MARKETING template is the most expensive category).',
              templatePreview(template),
              { stringMax: CONFIRMATION_TEXT_MAX, confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }
        let result: Awaited<ReturnType<typeof api.nevApi>>;
        try {
          result = await api.nevApi('POST', `${BASE}/${id}/submit`);
        } catch (sendFailure) {
          const unknown = unknownOutcomeError(sendFailure, 'The submission to Meta', 'nevent_list_whatsapp_templates view get (status PENDING means it went through)');
          if (unknown) return err(unknown);
          throw sendFailure;
        }
        auditAction('nevent_submit_whatsapp_template', { templateId: params.template_id });
        return ok({ done: true, submitted: true, template: projectTemplateDetail(result.data), note: 'Meta is reviewing it. Check the result with nevent_list_whatsapp_templates view get.' });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function createTemplate(api: WriteApi, params: Params & { action: WhatsAppManageAction } & Record<string, unknown>): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
  const p = params as {
    template_name?: string; language?: string; category?: string; body_text?: string; header_text?: string; footer_text?: string;
    variable_examples?: Record<string, string>; buttons?: Parameters<typeof toApiButtons>[0];
  };
  for (const [name, value] of [['template_name', p.template_name], ['language', p.language], ['category', p.category], ['body_text', p.body_text]] as const) {
    if (value === undefined) return err(invalidRequest(`Action "create" needs ${name}.`, `${name}_required`, name));
  }
  const name = p.template_name!;
  const language = p.language!;
  const available = asRecord(await api.nevApiGet(`${BASE}/name-available`, { name, language }));
  if (available['available'] === false) {
    return err(invalidRequest(`There is already a template called "${name}" in language ${language}. Pick another name (the same name can exist once per language).`, 'template_name_taken', 'template_name'));
  }
  const body: Record<string, unknown> = {
    templateName: name,
    language,
    category: p.category,
    templateType: 'STANDARD',
    bodyText: p.body_text,
    ...(p.header_text ? { headerFormat: 'TEXT', headerText: p.header_text } : {}),
    ...(p.footer_text ? { footerText: p.footer_text } : {}),
    ...(p.variable_examples ? { variableExamples: p.variable_examples } : {}),
    ...(p.buttons && p.buttons.length > 0 ? { buttons: toApiButtons(p.buttons) } : {}),
  };
  const created = (await api.nevApi('POST', BASE, body)).data;
  const missing = missingExamples(templateVariables(p.body_text, p.header_text), p.variable_examples);
  auditAction('nevent_manage_whatsapp_template', { action: 'create', templateId: asRecord(created)['id'], category: p.category, language });
  return ok({
    done: true,
    action: 'create',
    template: projectTemplateDetail(created),
    note: 'Saved as a DRAFT: nothing was sent to Meta. To use it in campaigns it must be sent with nevent_submit_whatsapp_template and approved.',
    ...(missing.length > 0 ? { warning: `No example value for: ${missing.join(', ')}. Nevent will fill a generic one; Meta reviews the examples, so realistic made-up values (variable_examples, action "update") improve the chance of approval.` } : {}),
  });
}

async function updateTemplate(api: WriteApi, id: string, params: Params, existing: Record<string, unknown>): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
  const p = params as {
    body_text?: string; header_text?: string; footer_text?: string; variable_examples?: Record<string, string>; buttons?: Parameters<typeof toApiButtons>[0];
  };
  const status = typeof existing['status'] === 'string' ? existing['status'] : undefined;
  if (status !== 'DRAFT') {
    return err(invalidRequest(`Only a DRAFT template can be edited here; this one is ${status ?? 'in an unknown state'}. Approved templates are edited in the Nevent admin panel.`, 'template_not_editable', 'template_id'));
  }
  const type = existing['templateType'];
  if (type !== undefined && type !== null && type !== 'STANDARD') {
    return err(invalidRequest('Only STANDARD text templates can be edited here; carousel templates are edited in the Nevent admin panel.', 'template_type_not_supported', 'template_id'));
  }
  const headerFormat = existing['headerFormat'];
  if (headerFormat !== undefined && headerFormat !== null && headerFormat !== 'TEXT') {
    return err(invalidRequest(`This template has a ${String(headerFormat)} header (needs an upload): edit it in the Nevent admin panel.`, 'template_header_not_supported', 'template_id'));
  }

  const unsupported = asArray(existing['buttons']).map((b) => String(asRecord(b)['type'])).filter((t) => !CARRIED_BUTTON_TYPES.has(t));
  if (p.buttons === undefined && unsupported.length > 0) {
    return err(
      invalidRequest(
        `This template has ${[...new Set(unsupported)].join(', ')} button(s) that cannot be written back from here, so editing it would lose them. Edit it in the Nevent admin panel, or send the full list of buttons (QUICK_REPLY, URL, PHONE_NUMBER) to replace them.`,
        'template_buttons_not_supported',
        'template_id'
      )
    );
  }

  // The endpoint REPLACES body, header, footer and buttons: whatever the caller did not send is carried over.
  const bodyText = p.body_text ?? (typeof existing['bodyText'] === 'string' ? existing['bodyText'] : undefined);
  if (bodyText === undefined) return err(invalidRequest('The template has no text yet: send body_text.', 'body_text_required', 'body_text'));
  const currentHeader = typeof existing['headerText'] === 'string' ? existing['headerText'] : '';
  const currentFooter = typeof existing['footerText'] === 'string' ? existing['footerText'] : '';
  const headerText = p.header_text ?? currentHeader;
  const footerText = p.footer_text ?? currentFooter;
  const buttons = p.buttons !== undefined ? toApiButtons(p.buttons) : existingButtons(existing);
  // Examples of variables the new text no longer uses are dropped: Meta reviews every example sent, and a stale one
  // (a value for a variable that was removed from the body) can get the template rejected.
  const used = new Set(templateVariables(bodyText, headerText, ...buttons.map((b) => (typeof b['url'] === 'string' ? b['url'] : undefined))));
  const examples: Record<string, unknown> = Object.fromEntries(
    Object.entries({ ...asRecord(existing['variableExamples']), ...(p.variable_examples ?? {}) }).filter(([name]) => used.has(name))
  );
  const droppedExamples = Object.keys(p.variable_examples ?? {}).filter((name) => !used.has(name));
  const body: Record<string, unknown> = {
    templateType: 'STANDARD',
    bodyText,
    ...(headerText !== '' ? { headerFormat: 'TEXT', headerText } : {}),
    ...(footerText !== '' ? { footerText } : {}),
    ...(Object.keys(examples).length > 0 ? { variableExamples: examples } : {}),
    ...(buttons.length > 0 ? { buttons } : {}),
  };
  const updated = (await api.nevApi('PUT', `${BASE}/${id}`, body)).data;
  const missing = missingExamples(templateVariables(bodyText, headerText), examples);
  auditAction('nevent_manage_whatsapp_template', { action: 'update', templateId: params.template_id, fields: Object.keys(params).filter((k) => !['action', 'template_id'].includes(k)) });
  return ok({
    done: true,
    action: 'update',
    template: projectTemplateDetail(updated),
    ...(droppedExamples.length > 0 ? { ignored_examples: `Not sent: ${droppedExamples.join(', ')} (the text has no such {{variable}}).` } : {}),
    ...(missing.length > 0 ? { warning: `No example value for: ${missing.join(', ')}. Nevent will fill a generic one; realistic made-up values (variable_examples) improve the chance of approval.` } : {}),
  });
}

async function deleteTemplate(api: WriteApi, id: string, rawId: unknown, existing: Record<string, unknown>, confirmed: boolean): Promise<ReturnType<typeof ok> | ReturnType<typeof err>> {
  const status = typeof existing['status'] === 'string' ? existing['status'] : undefined;
  if (status === undefined || !DELETABLE_STATES.has(status)) {
    return err(invalidRequest(`Only a DRAFT or REJECTED template can be deleted; this one is ${status ?? 'in an unknown state'}.`, 'template_not_deletable', 'template_id'));
  }
  if (!confirmed) {
    return err(confirmationRequired('confirmed', 'delete_whatsapp_template', 'the template is DELETED for good; it cannot be recovered (a new one has to be created again).', templatePreview(existing), { stringMax: CONFIRMATION_TEXT_MAX }));
  }
  await api.nevApi('DELETE', `${BASE}/${id}`);
  auditAction('nevent_manage_whatsapp_template', { action: 'delete', templateId: rawId, status });
  return ok({ done: true, action: 'delete', template_id: rawId });
}
