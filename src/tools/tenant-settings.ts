/**
 * Organization settings writes (coverage phase 5, WRITE).
 *
 *  1. nevent_update_regional_settings — country, time zone, reporting currency and communication language
 *  2. nevent_event_complement         — mark an event as a complement (accommodation, transport...) or not
 *
 * ## nevent_update_regional_settings — PUT /tenants/{id}/regional-context (TenantRegionalContextController)
 *
 *  - ADMIN/OWNER/SUPERADMIN; the path id is checked against the caller's reach (a parent could edit a child), so the tool ALWAYS sends the
 *    tenant of the session.
 *  - The PUT REPLACES the four own values: a null / omitted one means "inherit". The tool reads the current own values first and sends all four,
 *    so changing one field never clears the others. (Clearing a value back to "inherit" is not offered: do it in the admin panel.)
 *  - 409 `regional-context.flag-off` when the organization has not enabled `I18N_TENANT_CONTEXT`; changing the language needs `I18N_COMMUNICATION_LANGUAGE`.
 *  - It is audited (fail-closed), publishes `RegionalContextChanged` and the descendants that inherit a value change with it. The time zone moves report
 *    days and the sending window (a scheduled campaign keeps its UTC instant); the reporting currency only values REPORTS (not prices, not checkout).
 *  - Classified WRITE with the preview + confirmation token: it is reversible, audited and moves no money.
 *
 * ## nevent_event_complement — PUT /events/{id}/complement (EventRestController, nevent-work#474)
 *
 *  - ADMIN/OWNER/SUPERADMIN, hierarchical tenant reach, `@PrivilegedAudit`. Body `{complement: boolean}`.
 *  - Sets the event nature to COMPLEMENT (or restores the previous one). Idempotent; 409 for WAITLIST / REGISTRATION events. It keeps the sale behaviour of the
 *    event; nothing was found in nev-api that changes a public page or a price because of it, but the CRM lists and reports group by nature. Preview + confirmation token.
 *
 * @module tools/tenant-settings
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asRecord, asArray } from './read-support.js';
import { writeAnnotations, confirmationRequired, auditAction, eventNameOf } from './ops-support.js';
import { confirmationIdentity, evaluateConfirmation, claimConfirmationToken, TOKEN_ALREADY_USED_MESSAGE } from './confirmation-token.js';
import { UpdateRegionalSettingsSchema, EventComplementSchema } from '../schemas/tenant-settings.js';

const FIELDS = [
  ['operating_country', 'operatingCountry'],
  ['time_zone', 'timeZone'],
  ['reporting_currency', 'reportingCurrency'],
  ['communication_language', 'communicationLanguage'],
] as const;

/** The own values of a `RegionalContextView`, in snake case, `null` when inherited. */
function ownValues(view: unknown): Record<string, string | null> {
  const own = asRecord(asRecord(view)['own']);
  return Object.fromEntries(FIELDS.map(([snake, camel]) => [snake, typeof own[camel] === 'string' ? (own[camel] as string) : null]));
}

/** The effective values of a view, `{ value, source }` in snake case. */
function effectiveValues(view: unknown): Record<string, unknown> {
  const effective = asRecord(asRecord(view)['effective']);
  return Object.fromEntries(FIELDS.map(([snake, camel]) => [snake, { value: asRecord(effective[camel])['value'] ?? null, source: asRecord(effective[camel])['source'] ?? 'UNSET' }]));
}

/**
 * Register the organization settings tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source and tenant).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerTenantSettingsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const writer = new WriteApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_update_regional_settings',
    'Change the regional settings of the organization you work in: operating country, time zone, reporting currency and communication language (give only the ones to change; the others keep their value). The time zone moves the day boundaries of reports and the sending window (scheduled campaigns keep their instant); the reporting currency only changes how REPORTS are valued, not ticket prices or the checkout; the language is the default for messages to contacts without their own; organizations below this one that inherit a value change with it. It is a two-step action: FIRST call without confirmed (nothing changes; returns the values now, the values after, how many scheduled campaigns and sub-organizations are affected and a confirmation_token), show it to the user, and only after they explicitly agree call again with the same parameters, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the settings changed). It is audited by Nevent and can be undone by setting the old values. The organization must have the regional context enabled (otherwise 409 flag-off). Use nevent_get_regional_settings to read them. Needs the Admin or Owner role. The organization is always the one of the session. Not offered to the support assistant. Also known as: zona horaria, moneda de los informes, país de operación, idioma de comunicación, ajustes regionales (Ajustes > Organización > Regional).',
    UpdateRegionalSettingsSchema,
    writeAnnotations('Update regional settings', { destructive: true, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_update_regional_settings');
      if (denied) return err(denied);

      const requested = Object.fromEntries(FIELDS.filter(([snake]) => params[snake] !== undefined).map(([snake]) => [snake, params[snake]!]));
      if (Object.keys(requested).length === 0) return err(invalidRequest('Give at least one setting to change.', 'nothing_to_change'));
      const { tenantId } = confirmationIdentity(dataClient);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) return err(invalidRequest('The organization of this session could not be determined: sign in again.', 'no_active_tenant'));
      const path = `/tenants/${encodeURIComponent(tenantId)}/regional-context`;

      try {
        const view = await writer.nevApiGet(path);
        const record = asRecord(view);
        if (record['flagEnabled'] !== true) {
          return err(invalidRequest('NOTHING WAS CHANGED. This organization has not enabled the regional context (I18N_TENANT_CONTEXT), so Nevent refuses to change it. Ask Nevent to enable it.', 'regional_context_disabled'));
        }
        // The PUT replaces all four values: never build it from a view that does not show them all (a missing one would be sent as "inherit").
        const ownRecord = asRecord(record['own']);
        if (Object.keys(ownRecord).length === 0 || FIELDS.some(([, camel]) => !(camel in ownRecord))) {
          return err(invalidRequest('NOTHING WAS CHANGED. The regional settings read from Nevent do not show the four own values, so a replacement could clear some of them. Change them in the Nevent admin panel.', 'regional_view_unexpected'));
        }
        const before = ownValues(view);
        const after = { ...before, ...requested } as Record<string, string | null>;
        const changed = Object.keys(requested).filter((k) => before[k] !== after[k]);
        if (changed.length === 0) return ok({ done: true, unchanged: true, message: 'The organization already has those values.', own: before });
        const scheduled = asArray(record['scheduledCampaigns']).length;
        const descendants = asArray(record['affectedDescendants']).length;

        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_update_regional_settings',
          params: requested,
          facts: { own: before, scheduled, descendants },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'update_regional_settings',
              `the regional settings of the organization change (${changed.join(', ')}). Time zone: report days and the sending window move (${scheduled} scheduled campaign(s) keep their UTC instant). Reporting currency: only reports are valued differently. ${descendants} sub-organization(s) that inherit a value change with it. Audited by Nevent; undo by setting the old values.`,
              { before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, after[k]])), scheduled_campaigns: scheduled, affected_sub_organizations: descendants },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }

        if (!claimConfirmationToken(decision.token)) return err(invalidRequest(TOKEN_ALREADY_USED_MESSAGE, 'confirmation_already_used'));
        const body = Object.fromEntries(FIELDS.map(([snake, camel]) => [camel, after[snake]]));
        const put = (await writer.nevApi('PUT', path, body)).data;
        const updated = Object.keys(asRecord(put)).length > 0 ? put : await writer.nevApiGet(path);
        auditAction('nevent_update_regional_settings', { fields: changed });
        return ok({ done: true, changed, effective: effectiveValues(updated), own: ownValues(updated) });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  server.tool(
    'nevent_event_complement',
    'Mark an event as a COMPLEMENT (accommodation, transport, shuttle, camping, parking or another add-on sold on top of a ticket) or say it is not (event_id from nevent_list_events). complement=true sets the event nature to COMPLEMENT; complement=false dismisses the suggestion and restores the previous nature. It keeps how the event is sold and does not change prices; it changes how Nevent classifies the event in lists and reports. Waitlists and registrations cannot be reviewed as complements (409). It can be undone by calling it again with the opposite value and is audited by Nevent. It is a two-step action: FIRST call without confirmed (nothing changes; returns the event, what would happen and a confirmation_token); only after the user agrees call again with the same parameters, confirmed=true and that token (valid 10 minutes). Needs the Admin or Owner role and an event of the active organization (or a sub-organization). Not offered to the support assistant. Also known as: complemento, alojamiento, transporte, lanzadera, camping, revisar complementos (Contenido > Eventos).',
    EventComplementSchema,
    writeAnnotations('Review event complement', { destructive: false, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_event_complement');
      if (denied) return err(denied);

      try {
        const raw = await writer.nevApiGet(`/events/${encodeURIComponent(params.event_id)}`);
        const event = asRecord(asRecord(raw)['event'] ?? raw);
        const nature = typeof event['nature'] === 'string' ? event['nature'] : undefined;
        if (nature === 'WAITLIST' || nature === 'REGISTRATION') {
          return err(invalidRequest(`NOTHING WAS CHANGED. A ${nature} event cannot be reviewed as a complement.`, 'event_not_reviewable', 'event_id'));
        }
        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_event_complement',
          params: { event_id: params.event_id, complement: params.complement },
          facts: { nature: nature ?? 'UNKNOWN' },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              params.complement ? 'mark_event_as_complement' : 'unmark_event_as_complement',
              params.complement
                ? 'the event is classified as a COMPLEMENT (add-on) in lists and reports; its sale behaviour and prices do not change. Reversible.'
                : 'the complement suggestion is dismissed and the previous nature is restored. Reversible.',
              { event_id: params.event_id, event: eventNameOf(raw), current_nature: nature ?? 'UNKNOWN' },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }
        if (!claimConfirmationToken(decision.token)) return err(invalidRequest(TOKEN_ALREADY_USED_MESSAGE, 'confirmation_already_used'));
        const updated = asRecord((await writer.nevApi('PUT', `/events/${encodeURIComponent(params.event_id)}/complement`, { complement: params.complement })).data);
        auditAction('nevent_event_complement', { eventId: params.event_id, complement: params.complement, nature: updated['eventNature'] });
        return ok({ done: true, event_id: params.event_id, complement: params.complement, event_nature: updated['eventNature'] });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
