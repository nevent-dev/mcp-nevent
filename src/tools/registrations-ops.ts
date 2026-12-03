/**
 * Landing registration decisions (coverage phase 3, WRITE).
 *
 *  1. nevent_review_registrations — approve or reject registrations that wait for the organizer's approval
 *
 * Listing them is `nevent_list_registrations` (registrations-read.ts), a separate READ tool.
 *
 * ## Endpoints (nev-api LandingRegistrationAdminRestController, verified on origin/development)
 *
 * | action  | endpoint                                            | notes |
 * |---------|-----------------------------------------------------|-------|
 * | approve | POST /admin/landing-registrations/{purchaseId}/approve | ADMIN / OWNER / SUPERADMIN; tenant from the JWT (a purchase of another tenant answers 400); only PENDING_APPROVAL (400); creates one AVAILABLE ticket (price 0) per attendee and sets the purchase SUCCEEDED; answers the tickets |
 * | reject  | POST /admin/landing-registrations/{purchaseId}/reject  | same; sets the purchase FAILED; 204; no ticket |
 *
 * ## What the backend does NOT do (verified in LandingRegistrationAdminService)
 *
 *  - It sends no e-mail on approve or reject (the calls are `TODO` in the service): the person is not told.
 *  - Approve does not check the capacity or the sales window of the ticket type.
 *  - It cannot be undone through the API.
 *
 * ## Pre-read before any write
 *
 * Every call first re-reads the registrations that are PENDING_APPROVAL now (`GET /admin/landing-registrations`)
 * and refuses the WHOLE call, before any POST, when one of the ids is not among them (decided meanwhile, never
 * existed, another tenant). The confirmation of a reject / multi-decision then shows, per id, the event, the
 * ticket count and the attendees as initials + masked e-mail, so the user agrees to people they have seen.
 *
 * Classification: WRITE, not DELETE. Nothing is sent to anyone and no money moves; the tickets are free
 * registrations the organizer chose to accept. `openWorldHint` is therefore false. A reject, or a decision on
 * more than one registration at once, still needs `confirmed: true`.
 *
 * @module tools/registrations-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { NeventApiError } from '../clients/base-client.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, asArray, asRecord, invalidRequest } from './read-support.js';
import { projectRegistration } from './channel-projections.js';
import { writeAnnotations, confirmationRequired, auditAction } from './ops-support.js';
import { ReviewRegistrationsSchema, type RegistrationAction } from '../schemas/registrations.js';
import { maskPiiInString } from '../pii-mask.js';

/** Error codes after which the next registrations would fail the same way: stop instead of retrying. */
const STOP_ON_CODES = new Set(['forbidden', 'invalid_token', 'rate_limit_exceeded', 'missing_token', 'network_error']);

/** Attendees listed per registration in the confirmation (the rest is counted). */
const CONFIRMATION_ATTENDEES_MAX = 3;

/** One line per registration for the confirmation: event, ticket count and the attendees as initials + masked e-mail. */
function registrationLine(row: Record<string, unknown>): string {
  const attendees = asArray(row['attendees']).map((a) => {
    const attendee = asRecord(a);
    return [attendee['name'], attendee['email']].filter((v) => typeof v === 'string').join(' ');
  });
  const shown = attendees.slice(0, CONFIRMATION_ATTENDEES_MAX).join('; ');
  const rest = Number(row['ticket_count'] ?? attendees.length) - Math.min(attendees.length, CONFIRMATION_ATTENDEES_MAX);
  const event = typeof row['eventName'] === 'string' ? row['eventName'].slice(0, 80) : String(row['eventId'] ?? 'unknown event');
  return `${String(row['purchase_id'])}: event "${event}", ${String(row['ticket_count'] ?? 0)} ticket(s)${shown ? `, ${shown}` : ''}${rest > 0 ? ` (+${rest} more)` : ''}`;
}

interface DecisionResult {
  purchase_id: string;
  status: 'approved' | 'rejected' | 'failed' | 'not_attempted';
  tickets_created?: number;
  error_code?: string;
  error?: string;
}

/**
 * Register the landing registration decision tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerRegistrationOpsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_review_registrations',
    'Approve or reject registrations that people made from an event\'s landing page and that wait for the organizer\'s approval (get the purchase_id of each from nevent_list_registrations). approve: each registration gets its ticket(s), free of charge and available at once. reject: each registration is closed as FAILED and no ticket is issued. Neither can be undone from here. A reject, and any decision on more than one registration in the same call (up to 25), needs confirmed=true after the user explicitly agreed to THAT decision for THOSE registrations; the first call without it changes nothing. Each registration is decided on its own and gets its own result (a failure does not undo the others). Nevent does not e-mail the person when you approve or reject: tell the user so they can let them know. Only registrations still waiting (PENDING_APPROVAL) can be decided: every id is checked against the pending list before anything is changed, and one that is not pending (or not found) refuses the whole call. The confirmation of a reject or of several decisions shows, per registration, the event, the number of tickets and the attendees as initials and masked e-mail. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: aprobar inscripciones, rechazar inscripciones, registros pendientes de aprobación, solicitudes de acceso al evento (Contenido > Experiencias > Registros).',
    ReviewRegistrationsSchema,
    writeAnnotations('Approve or reject landing registrations', { destructive: true, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_review_registrations');
      if (denied) return err(denied);

      const action: RegistrationAction = params.action;
      const ids = [...new Set(params.purchase_ids)];

      // Re-read what is pending NOW and refuse the whole call, before any write, if an id is not (or no longer) among it.
      let pending: Map<string, Record<string, unknown>>;
      try {
        const rows = asArray(await api.nevApiGet('/admin/landing-registrations', { state: 'PENDING_APPROVAL' }));
        pending = new Map(rows.map((row) => projectRegistration(row)).map((row) => [String(row['purchase_id']), row] as const));
      } catch (caught) {
        return err(explainError(caught));
      }
      const notPending = ids.filter((id) => !pending.has(id));
      if (notPending.length > 0) {
        return err(
          invalidRequest(
            `NOTHING WAS CHANGED. ${notPending.length} of the ${ids.length} registration(s) are not waiting for approval right now (already decided, not found, or not of this organization): ${notPending.join(', ')}. ` +
              'No registration of this call was decided. List the pending ones again with nevent_list_registrations and use only those ids.',
            'registration_not_pending',
            'purchase_ids'
          )
        );
      }

      if ((action === 'reject' || ids.length > 1) && params.confirmed !== true) {
        return err(
          confirmationRequired(
            'confirmed',
            `${action}_registrations`,
            action === 'reject'
              ? `${ids.length} registration(s) are REJECTED: they are closed as failed, no ticket is issued and this cannot be undone from here. Nevent does not tell the person.`
              : `${ids.length} registrations are APPROVED at once: each one gets its ticket(s) free of charge, available immediately, and this cannot be undone from here. Nevent does not tell the people.`,
            { action, registrations: ids.length, details: ids.map((id) => registrationLine(pending.get(id)!)) },
            { stringMax: 400 }
          )
        );
      }

      const results: DecisionResult[] = [];
      let stopped = false;
      for (const id of ids) {
        if (stopped) {
          results.push({ purchase_id: id, status: 'not_attempted' });
          continue;
        }
        try {
          const response = await api.nevApi('POST', `/admin/landing-registrations/${id}/${action}`);
          results.push(
            action === 'approve'
              ? { purchase_id: id, status: 'approved', tickets_created: asArray(response.data).length }
              : { purchase_id: id, status: 'rejected' }
          );
        } catch (caught) {
          const envelope = explainError(caught).error;
          results.push({ purchase_id: id, status: 'failed', error_code: envelope.code, error: maskPiiInString(envelope.message).slice(0, 300) });
          if (caught instanceof NeventApiError && STOP_ON_CODES.has(envelope.code)) stopped = true;
        }
      }

      const done = results.filter((r) => r.status === 'approved' || r.status === 'rejected').length;
      auditAction('nevent_review_registrations', { action, requested: ids.length, decided: done });
      const body = {
        action,
        requested: ids.length,
        decided: done,
        failed: results.filter((r) => r.status === 'failed').length,
        not_attempted: results.filter((r) => r.status === 'not_attempted').length,
        results,
        note: 'Nevent does not e-mail the person about this decision.',
      };
      if (done === 0) {
        const first = results.find((r) => r.status === 'failed');
        return err({
          error: {
            type: 'invalid_request',
            code: first?.error_code ?? 'no_registration_decided',
            message:
              `NONE of the registrations was ${action === 'approve' ? 'approved' : 'rejected'}. ${first?.error ?? ''} ` +
              `Per registration: ${results.map((r) => `${r.purchase_id}=${r.status}${r.error_code ? `(${r.error_code})` : ''}`).join(', ')}.`.trim(),
          },
        });
      }
      return ok(body);
    }
  );
}
