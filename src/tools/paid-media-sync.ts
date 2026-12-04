/**
 * Ad audience upload (coverage phase 5, DELETE class): nevent_sync_ad_audience.
 *
 * `POST /api/ads/{provider}/audiences/sync?segmentId=` uploads the WHOLE segment to Meta / Google / TikTok as a customer-match audience:
 * hashed e-mail, phone, first and last name, city, country, gender and birth date plus the RAW Nevent user id. nev-api only drops deleted contacts and
 * those with the Meta audience opt-out (contacts who unsubscribed from e-mail are uploaded), replaces the audience (an empty segment deletes it on Meta),
 * and Meta's disconnect only unlinks locally. A transfer of personal data to a third party: DELETE class, preview + confirmation token bound to the segment
 * size and the audience state. See `paid-media-extra.ts` for the other endpoints verified.
 *
 * @module tools/paid-media-sync
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asArray, asRecord } from './read-support.js';
import { writeAnnotations, confirmationRequired, auditAction, projectSegment, unknownOutcomeError } from './ops-support.js';
import { evaluateConfirmation, claimConfirmationToken, TOKEN_ALREADY_USED_MESSAGE } from './confirmation-token.js';
import { SyncAdAudienceSchema } from '../schemas/paid-media-extra.js';

/**
 * Register the audience upload tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source and confirmation identity).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerPaidMediaSyncTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const writer = new WriteApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_sync_ad_audience',
    'UPLOAD the contacts of a Nevent segment to an ad provider (Meta, Google or TikTok) as a custom audience (customer match), to target or exclude them in ads. THIS TRANSFERS PERSONAL DATA of every contact in the segment to a third party and cannot be recalled: e-mail, phone, first and last name, city, country, gender and date of birth (hashed) plus the Nevent user id (NOT hashed). Nevent excludes only deleted contacts and those with the ad-audience opt-out: contacts who unsubscribed from e-mail ARE still uploaded, so the user must be sure the segment is built on advertising consent. The sync REPLACES the audience (an empty segment deletes it on Meta) and runs in the background (follow it with nevent_paid_audiences); the segment is then re-synced automatically every few hours. It is a two-step action: FIRST call without confirmed (nothing is sent; returns the segment, its size, the data that would be uploaded and a confirmation_token), show it to the user, and only after they explicitly agree to upload THIS segment to THIS provider call again with the same parameters, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the segment size or the audience state changed). Needs the audiences feature enabled for the provider and the organization (nevent_paid_audiences view capability), the Attribution module and the Admin or Owner role. Not offered to the support assistant nor to read-only connections. Scoped to the active tenant by the session JWT. Also known as: sincronizar audiencia con Meta, subir segmento a anuncios, público personalizado, customer match, lista de clientes a Google Ads o TikTok (Marketing > Paid media > Audiencias).',
    SyncAdAudienceSchema,
    writeAnnotations('Sync ad audience', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_sync_ad_audience');
      if (denied) return err(denied);
      try {
        const capability = asRecord(await writer.nevApiGet(`/api/ads/${params.provider}/audiences/capability`));
        if (capability['supported'] !== true || capability['connected'] !== true) {
          return err(invalidRequest(`NOTHING WAS SENT. Audience sync is not available for ${params.provider}: ${String(capability['message'] ?? 'not supported or not connected')}.`, 'audience_sync_unavailable'));
        }
        if (capability['needsTos'] === true) {
          return err(invalidRequest(`NOTHING WAS SENT. ${params.provider} needs the custom audience terms of service to be accepted first (in the ad account).`, 'tos_required'));
        }
        // The segment is read with the user's own token: a segment of another organization is a 404 here.
        const segment = projectSegment(await writer.nevApiGet(`/segments/${encodeURIComponent(params.segment_id)}`));
        const size = typeof segment['estimatedCount'] === 'number' ? segment['estimatedCount'] : undefined;
        if (size === undefined || !Number.isFinite(size)) {
          return err(invalidRequest('NOTHING WAS SENT. Nevent did not report how many contacts the segment has, so the upload cannot be confirmed (an empty segment would delete the audience). Open the segment in nevent_get_segment and try again.', 'segment_size_unknown', 'segment_id'));
        }
        if (size === 0) {
          return err(invalidRequest('NOTHING WAS SENT. The segment is empty: syncing it would DELETE the audience on Meta.', 'empty_segment'));
        }
        const existing = asArray(await writer.nevApiGet(`/api/ads/${params.provider}/audiences`)).map((a) => asRecord(a)).find((a) => a['segmentId'] === params.segment_id);

        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_sync_ad_audience',
          params: { provider: params.provider, segment_id: params.segment_id },
          facts: { size, modified_at: segment['modifiedAt'] ?? null, status: existing?.['status'] ?? 'NEW', updated_at: existing?.['updatedAt'] ?? null },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
          change: { fact: 'size', describe: (from, to) => `el tamaño del segmento ha cambiado (${from} → ${to})` },
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'sync_ad_audience',
              `the contacts of this segment (${size ?? 'unknown number of'} people) are UPLOADED to ${params.provider} as a custom audience: hashed e-mail, phone, first and last name, city, country, gender and date of birth, plus the Nevent user id unhashed. This is a transfer of personal data to a third party. Contacts who unsubscribed from e-mail are NOT excluded (only deleted contacts and the ad-audience opt-out are). The audience is REPLACED and re-synced automatically every few hours; removing it later only unlinks it in Nevent (Meta keeps the uploaded data until it is deleted in Meta Ads Manager).`,
              { provider: params.provider, segment_id: params.segment_id, segment: segment['name'] ?? segment['label'], contacts: size ?? 'unknown', audience_state_now: existing?.['status'] ?? 'not synchronised yet', last_synced_at: existing?.['lastSyncedAt'] ?? null },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }

        if (!claimConfirmationToken(decision.token)) return err(invalidRequest(TOKEN_ALREADY_USED_MESSAGE, 'confirmation_already_used'));
        let accepted: Record<string, unknown>;
        try {
          accepted = asRecord((await writer.nevApi('POST', `/api/ads/${params.provider}/audiences/sync`, undefined, { segmentId: params.segment_id })).data);
        } catch (failure) {
          const unknown = unknownOutcomeError(failure, 'The audience sync', 'nevent_paid_audiences');
          if (unknown) return err(unknown);
          throw failure;
        }
        auditAction('nevent_sync_ad_audience', { provider: params.provider, segmentId: params.segment_id, contacts: size ?? null });
        return ok({
          done: true,
          provider: params.provider,
          segment_id: params.segment_id,
          contacts: size ?? null,
          status: accepted['status'] ?? 'PENDING',
          note: 'Accepted and running in the background: follow it with nevent_paid_audiences (status and updatedAt change when it finishes).',
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
