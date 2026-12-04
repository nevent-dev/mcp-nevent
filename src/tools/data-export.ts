/**
 * Spreadsheet exports with personal data (coverage phase 4, WRITE).
 *
 *  1. nevent_export — builds an Excel file of the attendees or the sales of one event, or the members of one
 *     segment, and returns a temporary download link
 *
 * ## Why it is a WRITE tool, not a READ one
 *
 * Verified on nev-api `origin/development` (9c66ebcb, `ExportRestController` / `ExportFacade`): each call builds the
 * whole XLSX in memory, UPLOADS it to the export S3 bucket (`{tenantId}/{yyyy}/{MM}/{uuid}.xlsx`, never deleted by
 * the code), writes a privileged-audit row and answers a signed URL valid 10 minutes. There is no row cap. The
 * coupon export of phase 2 does the same and was classified READ because a coupon sheet holds no person; these
 * three sheets hold names, e-mails, phones, birth dates and, for segments, the tax id (`fiscalId`) and social
 * profiles. A call that stores a file with that data is not a read: the tool is WRITE, needs `confirmed`, is
 * absent from read-only mode, counts against the per-user write limit, and is excluded from bearer-passthrough
 * (the support bot) and from read-only OAuth clients (`EXCLUDED_TOOLS_*`) as well.
 *
 * The consent is bound to what the user saw: the preview reads the event / segment (so an unknown id fails before
 * anyone is asked) and returns a `confirmation_token` over the tool, the kind, the id and the name; a confirmed call
 * without it, with an expired one, or for another target does not create the file.
 *
 * ## Unknown outcome, and replay
 *
 * The call waits at most 25 s ({@link TIMEOUTS.HEAVY_MS}). A timeout, a network failure or a 5xx (a 502 / 504 from the
 * gateway while nev-api keeps working) means the file MAY have been created and the link lost, so those answer
 * `outcome_unknown` through `unknownOutcomeError` (check the admin panel, do not retry blindly); a 4xx means it
 * was refused and nothing was created. The `confirmation_token` is stateless (HMAC over tool, user, organization,
 * kind, id and name, valid 10 minutes) and is NOT consumed: replaying the same confirmed call within its 10 minutes
 * creates ANOTHER file (and another audit row). That is bounded by the 10 minutes, the per-user write limit and the
 * audit trail, and the tool tells the model not to repeat a call without the user asking for it again.
 *
 * The file is never fetched or returned: only the link and its lifetime. nev-api does not report the row count,
 * so none is returned either.
 *
 * ## Endpoints (all GET, tenant from the JWT, role ADMIN / OWNER / SUPERADMIN)
 *
 * | kind            | endpoint                              | columns |
 * |-----------------|---------------------------------------|---------|
 * | attendants      | GET /export/event/{id}/attendants     | ticket, name, surnames, e-mail, gender, phone, birth date, state, validation, per-experience and form answers |
 * | sales           | GET /export/event/{id}/sales          | ticket, name, surnames, e-mail, phone, product, quantity, size, delivery |
 * | segment_members | GET /export/segment/{id}/members      | id, name, surnames, tax id, birth date, gender, e-mail, phone, photo, headline, description, social profiles |
 *
 * @module tools/data-export
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asRecord } from './read-support.js';
import { writeAnnotations, confirmationRequired, auditAction, eventNameOf, unknownOutcomeError } from './ops-support.js';
import { TIMEOUTS } from '../config/timeouts.js';
import { evaluateConfirmation } from './confirmation-token.js';
import { ExportSchema, type ExportKind } from '../schemas/ai-analytics.js';

/** Lifetime of the signed link nev-api hands out (`AWSS3Client`: `Duration.ofMinutes(10)`). */
export const EXPORT_LINK_MINUTES = 10;

const CONTENT: Readonly<Record<ExportKind, string>> = {
  attendants: 'the attendees of the event: name, surnames, e-mail, phone, gender, birth date, ticket, validation and their form answers',
  sales: 'the products sold at the event: buyer name, surnames, e-mail and phone, product, quantity, size and delivery',
  segment_members: 'the members of the segment: name, surnames, tax id, birth date, gender, e-mail, phone and social profiles',
};

/** Path of the nev-api export for `kind`, with its id already encoded. */
function exportPath(kind: ExportKind, id: string): string {
  const safe = encodeURIComponent(id);
  return kind === 'segment_members' ? `/export/segment/${safe}/members` : `/export/event/${safe}/${kind}`;
}

/**
 * Register the export tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerExportTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_export',
    'Create an Excel spreadsheet WITH PERSONAL DATA and return a temporary download link (valid 10 minutes) for the user to open in a browser; the file is never read here. kind "attendants" (needs event_id): the attendees of an event. kind "sales" (needs event_id): the products sold at an event with their buyers. kind "segment_members" (needs segment_id): the members of a segment, including tax id and social profiles. Each call stores a new file and is logged in the audit trail, so it asks for the user\'s explicit consent first: the first call (without confirmed) changes nothing, names the event or segment and returns a confirmation_token; show that to the user and only after they say yes call again with the same parameters, confirmed=true and that token (valid 10 minutes). There is no row limit, and a very large event or segment can take longer than the wait of about 25 seconds (then the answer is UNKNOWN OUTCOME: a file may exist but there is no link; do not retry blindly, ask the user to check or export it from the admin panel). Never repeat a confirmed call unless the user asks for another file: each one stores a new file. The row count is not available. Not offered to the support assistant nor to read-only connections. To only read numbers use the analytics tools instead. Scoped to the active tenant (and its sub-organizations) by the session JWT. Requires the Admin or Owner role. Also known as: exportar asistentes, descargar lista de asistentes, exportar ventas, exportar segmento, Excel de contactos, lista de invitados (Contenido > Experiencias > Exportar; Audiencia > Segmentos).',
    ExportSchema,
    writeAnnotations('Export to spreadsheet', { destructive: false, openWorld: false }),
    async (params) => {
      const denied = checkMode('nevent_export');
      if (denied) return err(denied);

      const kind = params.kind;
      const wantsSegment = kind === 'segment_members';
      if (wantsSegment && params.segment_id === undefined) {
        return err(invalidRequest('kind "segment_members" needs segment_id.', 'segment_id_required', 'segment_id'));
      }
      if (!wantsSegment && params.event_id === undefined) {
        return err(invalidRequest(`kind "${kind}" needs event_id.`, 'event_id_required', 'event_id'));
      }
      if (wantsSegment && params.event_id !== undefined) {
        return err(invalidRequest('event_id does not apply to kind "segment_members".', 'param_not_applicable', 'event_id'));
      }
      if (!wantsSegment && params.segment_id !== undefined) {
        return err(invalidRequest(`segment_id does not apply to kind "${kind}".`, 'param_not_applicable', 'segment_id'));
      }
      const id = (wantsSegment ? params.segment_id : params.event_id)!;

      // True once the export request itself was sent: only then may a failed call have created a file.
      let exportRequested = false;
      try {
        // The preview names what is exported: a missing or foreign id fails here, before anyone is asked to agree.
        const target = await api.nevApiGet(wantsSegment ? `/segments/${encodeURIComponent(id)}` : `/events/${encodeURIComponent(id)}`);
        const name = wantsSegment ? asRecord(target)['name'] : eventNameOf(target);
        const targetName = typeof name === 'string' && name.length > 0 ? name : undefined;
        const idParam = wantsSegment ? { segment_id: id } : { event_id: id };

        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_export',
          params: { kind, ...idParam },
          facts: { name: targetName ?? null },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              `export ${kind}`,
              `Nevent will build an Excel file with personal data (${CONTENT[kind]}), store it, and give a download link valid ${EXPORT_LINK_MINUTES} minutes. The creation is recorded in the audit log. The user is responsible for handling the file under data protection rules.`,
              { kind, [wantsSegment ? 'segment' : 'event']: targetName ?? '(no name)', id },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }

        // Logged before the request: a timed-out export may have stored a file although no link came back.
        auditAction('nevent_export_requested', { kind, [wantsSegment ? 'segmentId' : 'eventId']: id });
        exportRequested = true;
        const raw = asRecord(await api.nevApiGet(exportPath(kind, id), undefined, TIMEOUTS.HEAVY_MS));
        const url = raw['url'];
        if (typeof url !== 'string' || url.length === 0) {
          return err(invalidRequest('Nevent did not return a download link. Nothing can be given to the user; try again later or export from the admin panel.', 'export_without_link'));
        }
        return ok({
          kind,
          [wantsSegment ? 'segment_id' : 'event_id']: id,
          download_url: url,
          expires_in_minutes: EXPORT_LINK_MINUTES,
          note: 'Temporary link to an Excel file with personal data. Give it to the user to open in a browser now; do not try to fetch it, and do not repeat its content. The row count is not available.',
        });
      } catch (caught) {
        // Timeout, network failure or 5xx (502 / 504) of the export call: a file may exist but no link came back.
        if (exportRequested) {
          const unknown = unknownOutcomeError(caught, 'The export', 'the Nevent admin panel');
          if (unknown) return err(unknown);
        }
        return err(explainError(caught));
      }
    }
  );
}
