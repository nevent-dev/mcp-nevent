/**
 * Audience read tools of coverage phase 2 (READ).
 *
 *  1. nevent_segment_analysis — overlap of two segments, and which campaigns use one
 *  2. nevent_import_status    — contact imports: recent history and the state of one
 *
 * Kept apart from `audience-ops.ts` (which writes) so this file only ever imports the read
 * client: these tools are exposed in bearer-passthrough and to read-only OAuth clients.
 *
 * ## Endpoints (nev-api, verified on origin/development)
 *
 * | tool / view             | endpoint                                  | roles                    |
 * |-------------------------|-------------------------------------------|--------------------------|
 * | segment_analysis overlap| POST /segments/compare?segmentId1&2       | ADMIN, OWNER, SUPERADMIN |
 * | segment_analysis usage  | GET /segments/{id}/usage                  | ADMIN, OWNER, SUPERADMIN |
 * | import_status history   | GET /users/load/history                   | ADMIN, OWNER, SUPERADMIN |
 * | import_status status    | GET /users/load/{jobId}/status            | ADMIN, OWNER, SUPERADMIN, tenant-scoped query |
 *
 * `compare` is a POST only because of how nev-api declared it: it takes ids in the query and
 * computes an overlap; it saves and sends nothing.
 *
 * ## Why the import downloads are not offered
 *
 * `/users/load/{jobId}/files/rejected-rows`, `/files/diagnostic-report` and `/skipped-records`
 * return CSV files made of the rejected contact rows (names, e-mails, phones). They are not
 * streamed into a chat or turned into links here: the history view carries the counts and the
 * reasons (`issues`), and the files are downloaded from the Nevent admin.
 *
 * @module tools/audience-status
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import {
  READ_ONLY_ANNOTATIONS,
  explainError,
  invalidRequest,
  rejectInapplicableParams,
  asRecord,
  asArray,
  pick,
  capList,
  clip,
} from './read-support.js';
import {
  SegmentAnalysisSchema,
  ImportStatusSchema,
  IMPORT_HISTORY_DEFAULT_SIZE,
  type ImportStatusView,
} from '../schemas/audience-ops.js';

const USAGE_CAMPAIGNS_CAP = 50;
const IMPORT_ISSUES_CAP = 10;
const IMPORT_ROWS_CAP = 10;

const DOWNLOAD_NOTE =
  'The rejected rows and the diagnostic report of an import contain personal data of the contacts: they are downloaded from the Nevent admin (Audiencia > Importar > historial), not through this connector.';

/** One import job (history item) → counters, states and reasons; no file URLs, no row values. */
export function projectImportJob(raw: unknown): Record<string, unknown> {
  const job = asRecord(raw);
  const out = pick(job, [
    'id',
    'status',
    'createdAt',
    'successfulImports',
    'failedImports',
    'totalImports',
    'segmentId',
    'segmentName',
    'executionState',
    'terminalReason',
    'terminalRow',
    'sourceTotal',
    'processedCount',
    'acceptedCount',
    'rejectedCount',
    'rejectedDataCount',
    'rejectedSystemCount',
    'invalidEmailCount',
    'uncertainCount',
    'unprocessedCount',
    'invitationsFailed',
    'rejectedRowsFileStatus',
    'diagnosticReportStatus',
    'syncStatus',
    'syncErrorCode',
    'syncRetryable',
    'syncMissingCount',
    'syncPendingCount',
    'syncAcceptedCount',
    'supportReference',
  ]);
  if (job['filename'] !== undefined) out['filename'] = clip(job['filename'], 100);
  out['issues'] = capList(asArray(job['issues']), IMPORT_ISSUES_CAP, (issue) => {
    const rec = asRecord(issue);
    return {
      ...pick(rec, ['code', 'category', 'action', 'rowOutcome', 'field', 'occurrences']),
      message: clip(rec['message'], 240),
      rows: asArray(rec['rows']).slice(0, IMPORT_ROWS_CAP),
    };
  });
  out['validationErrors'] = capList(asArray(job['validationErrors']), IMPORT_ISSUES_CAP, (e) =>
    pick(e, ['headerName', 'occurrences'])
  );
  return out;
}

/** `JobStatus` → state and counters. */
export function projectJobStatus(raw: unknown): Record<string, unknown> {
  return pick(raw, ['state', 'recordsTotal', 'recordsOK', 'recordsKO']);
}

/** Segment comparison → both segments and the overlap figures. */
export function projectSegmentComparison(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw);
  return {
    segment1: pick(rec['segment1'], ['segmentId', 'segmentName', 'totalUsers']),
    segment2: pick(rec['segment2'], ['segmentId', 'segmentName', 'totalUsers']),
    ...pick(rec, ['commonUserCount', 'uniqueToSegment1Count', 'uniqueToSegment2Count', 'overlapPercentage']),
  };
}

/** Segment usage → counts and the campaigns that use it. */
export function projectSegmentUsage(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw);
  return {
    ...pick(rec, ['segmentId', 'totalCampaignCount', 'activeCampaignCount']),
    campaigns: capList(asArray(rec['campaigns']), USAGE_CAMPAIGNS_CAP, (c) =>
      pick(c, ['campaignId', 'campaignName', 'status', 'scheduledTime'])
    ),
  };
}

/**
 * nev-api `SegmentFacade.compareSegments` runs `executeSegment(id, 0, 100)` on each segment and
 * intersects the user ids of those two first pages only, so every figure it returns is bounded by 100.
 */
export const OVERLAP_SAMPLE_NOTE =
  'Calculado sobre los primeros 100 contactos de cada segmento, no sobre la audiencia completa. ' +
  'Computed on the first 100 contacts of each segment, not on the whole audience: the figures (at most 100 each) and the percentage are only a rough sample, ' +
  'not the real overlap. Do not use them to de-duplicate a send.';

/**
 * Register the 2 audience read tools of phase 2.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerAudienceStatusTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_segment_analysis
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_segment_analysis',
    'Analyse saved segments without changing anything. overlap: ESTIMATE how much TWO segments (segment_id and other_segment_id) share. nev-api intersects only the FIRST 100 contacts of each segment, not the whole audience, so the counts and the percentage are a rough sample (every count is at most 100), never the real size of the overlap; use it only as a rough hint that two audiences look alike or different, and say so to the user. Do NOT use it to decide who would receive two campaigns or to de-duplicate a send. usage: which campaigns use ONE segment, with their status and send time, and how many are active (a segment used by an active campaign cannot be archived); check it before editing a segment. Counts are computed live and can take a few seconds on big segments. To clone or recalculate a segment use nevent_manage_segment; to see the people use nevent_segment_execute. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: comparar segmentos, solape / solapamiento de audiencias, dónde se usa un segmento, campañas que usan el segmento (Audiencia > Segmentos).',
    SegmentAnalysisSchema,
    { title: 'Segment analysis (overlap, usage)', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_segment_analysis');
      if (denied) return err(denied);

      const view = params.view;
      if (view === 'overlap' && params.other_segment_id === undefined) {
        return err(invalidRequest('view "overlap" needs other_segment_id: the second segment to compare with.', 'other_segment_id_required', 'other_segment_id'));
      }
      if (view === 'usage' && params.other_segment_id !== undefined) {
        return err(invalidRequest('"other_segment_id" only applies to view "overlap".', 'param_not_applicable', 'other_segment_id'));
      }

      try {
        if (view === 'overlap') {
          const raw = await api.nevApiComputePost('/segments/compare', {
            segmentId1: params.segment_id,
            segmentId2: params.other_segment_id as string,
          });
          return ok({ view, data: projectSegmentComparison(raw), note: OVERLAP_SAMPLE_NOTE });
        }
        const raw = await api.nevApi(`/segments/${encodeURIComponent(params.segment_id)}/usage`);
        return ok({ view, data: projectSegmentUsage(raw) });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_import_status
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_import_status',
    'Follow the contact imports (CSV uploads) of the organization. history (default): the imports of the last 10 days, newest first, each with state, how many rows were accepted and rejected (data problems vs system problems, invalid e-mails, uncertain, unprocessed), the reasons in plain language (issues: code, field, how many rows, which first rows), the segment it fed and its sync status. status: live state and counters of ONE import (job_id from history), to poll while it runs. Use it to answer "did my import work / why were rows rejected". It never returns contact data or file links: the rejected-rows file and the diagnostic report hold personal data and are downloaded from the Nevent admin (Audiencia > Importar > historial). Starting an import is done in the admin. Scoped to the active tenant by the session JWT (an import of another organization answers not found). Requires the Admin or Owner role. Also known as: importación de contactos, carga de fans, subir CSV, estado de la importación, filas rechazadas (Audiencia > Importar).',
    ImportStatusSchema,
    { title: 'Import status', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_import_status');
      if (denied) return err(denied);

      const view: ImportStatusView = params.view ?? 'history';
      const rejected = rejectInapplicableParams(
        params as Record<string, unknown>,
        view,
        { history: ['page', 'page_size'], status: ['job_id'] },
        ['job_id', 'page', 'page_size']
      );
      if (rejected) return err(rejected);
      if (view === 'status' && params.job_id === undefined) {
        return err(invalidRequest('view "status" needs job_id: the `id` of an import in view "history".', 'job_id_required', 'job_id'));
      }

      try {
        if (view === 'status') {
          const raw = await api.nevApi(`/users/load/${encodeURIComponent(params.job_id as string)}/status`);
          return ok({ view, job_id: params.job_id, data: projectJobStatus(raw) });
        }
        const size = params.page_size ?? IMPORT_HISTORY_DEFAULT_SIZE;
        const page = params.page ?? 0;
        const raw = asRecord(await api.nevApi('/users/load/history', { page, size }));
        return ok({
          view,
          page,
          page_size: size,
          total: raw['total'],
          imports: asArray(raw['jobs']).map(projectImportJob),
          note: DOWNLOAD_NOTE,
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
