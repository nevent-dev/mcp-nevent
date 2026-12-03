/**
 * Landing registration list (coverage phase 3, READ).
 *
 *  1. nevent_list_registrations — the registrations made from an event's landing page that wait for the
 *     organizer's approval (or were approved / rejected), with the person's data masked
 *
 * Deciding them is `nevent_review_registrations` (registrations-ops.ts). This file only imports the read client.
 *
 * ## Personal data
 *
 * nev-api answers the whole `Purchase` document (names, e-mails, phones, fiscal ids, birth dates, form
 * answers, payment lines). The projection keeps ids, event, state and dates, the ticket type of each
 * attendee, the e-mail as `a***@domain` and the name as initials. Because it is still a list of people, the
 * tool is hidden from the support bot (bearer-passthrough) and from read-only OAuth clients
 * (`EXCLUDED_TOOLS_BEARER_PASSTHROUGH`, `EXCLUDED_TOOLS_READONLY_CLIENT`).
 *
 * ## Endpoint (nev-api LandingRegistrationAdminRestController, verified on origin/development)
 *
 * | endpoint                              | notes |
 * |---------------------------------------|-------|
 * | GET /admin/landing-registrations      | ADMIN / OWNER / SUPERADMIN; tenant from the JWT; `eventId`, `state` (default PENDING_APPROVAL); NOT paginated (the whole list comes back, newest first), so the tool caps it; never returns a provider's purchase request nor an abandoned cart |
 *
 * @module tools/registrations-read
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi, type ReadParams } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, asArray, capList } from './read-support.js';
import { projectRegistration } from './channel-projections.js';
import { ListRegistrationsSchema } from '../schemas/registrations.js';

const DEFAULT_LIMIT = 25;

/**
 * Register the landing registration list tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerRegistrationReadTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_list_registrations',
    'List the registrations people made from an event\'s landing page when the event needs the organizer\'s approval: by default those waiting for a decision (PENDING_APPROVAL), or the approved (SUCCEEDED) or rejected (FAILED) ones, optionally for one event, newest first. Each one shows its purchase_id (the id to approve or reject with nevent_review_registrations), event, state, date, how many tickets and the attendees with the e-mail masked (a***@domain) and the name as initials: the full personal data stays in the Nevent admin panel. Not available to the support assistant nor to read-only connections. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: registros pendientes de aprobación, solicitudes de inscripción, registros desde la landing, aprobar inscripciones (Contenido > Experiencias > Registros).',
    ListRegistrationsSchema,
    { title: 'List landing registrations', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_list_registrations');
      if (denied) return err(denied);

      try {
        const query: ReadParams = { eventId: params.event_id, state: params.state ?? 'PENDING_APPROVAL' };
        const limit = params.limit ?? DEFAULT_LIMIT;
        const rows = capList(asArray(await api.nevApi('/admin/landing-registrations', query)), limit, projectRegistration);
        return ok({
          state: query['state'],
          ...(params.event_id !== undefined ? { event_id: params.event_id } : {}),
          registrations: rows.items,
          total: rows.total,
          ...(rows.truncated ? { truncated: true, note: `Showing the newest ${limit} of ${rows.total}. Decide these first, then list again.` } : {}),
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
