/**
 * Read-only preview of a channel send (coverage phase 3, READ).
 *
 *  1. nevent_preview_channel_send — how many people a push to the whole app would reach and whether it is
 *     blocked right now, or how many SMS of a campaign failed or got stuck and could be resent
 *
 * The sends themselves are `nevent_send_push` and `nevent_resend_sms` (channel-sends.ts); this file only
 * imports the read client, so the answer is available to read-only connections and to the support bot.
 * Only counts come back: no recipient, phone or e-mail.
 *
 * ## Endpoints (nev-api CampaignRestController, verified on origin/development)
 *
 * | kind           | endpoint                                      | notes |
 * |----------------|-----------------------------------------------|-------|
 * | push_broadcast | GET /campaigns/push-broadcasts/audience-preview | ADMIN / OWNER / SUPERADMIN + `MODULE_SUPERAPP`; count cached 60 s; never takes the cooldown lock |
 * | sms_resend     | GET /campaigns/{id}/sms/resend-preview        | `{failedCount, stuckQueuedCount}`; campaign of the caller's tenant |
 *
 * Neither endpoint answers a price (see channel-sends.ts).
 *
 * @module tools/channel-preview
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest } from './read-support.js';
import { projectPushPreview, projectSmsResendPreview } from './channel-projections.js';
import { projectCampaign } from './ops-support.js';
import { PreviewChannelSendSchema } from '../schemas/channel-sends.js';

/** Campaign states from which nev-api accepts an SMS resend. */
const RESENDABLE_STATES = new Set(['EXECUTED', 'STOPPED']);

/**
 * Register the channel send preview tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerChannelPreviewTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_preview_channel_send',
    'Count before sending, without sending anything. kind push_broadcast: how many users of the organization\'s mobile app a push to the whole app would reach, when that was counted, when the last broadcast went out, and what blocks a send right now (cooldown after the last one, hourly / daily limits, INSUFFICIENT_CREDITS). kind sms_resend (needs campaign_id): how many SMS of a finished campaign FAILED or stayed QUEUED for over an hour and could be resent, and whether the campaign allows it (only EXECUTED or STOPPED campaigns). No price is available from the API: sending a push or an SMS debits credits per message. To send use nevent_send_push or nevent_resend_sms. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: audiencia del push, cuántos usuarios de la app, SMS fallidos, SMS no entregados, previsualizar reenvío (Comunicaciones > Push / Campañas > SMS).',
    PreviewChannelSendSchema,
    { title: 'Preview a push or SMS send', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_preview_channel_send');
      if (denied) return err(denied);

      try {
        if (params.kind === 'push_broadcast') {
          if (params.campaign_id !== undefined) {
            return err(invalidRequest('"campaign_id" only applies to kind "sms_resend".', 'param_not_applicable', 'campaign_id'));
          }
          const preview = projectPushPreview(await api.nevApi('/campaigns/push-broadcasts/audience-preview'));
          const blockers = preview['blockers'] as string[];
          return ok({
            kind: params.kind,
            audience: 'ALL users of the organization\'s app (no segments)',
            ...preview,
            can_send_now: blockers.length === 0 && Number(preview['audience_size']) > 0,
            cost: 'Not available from the API: each recipient is debited credits. INSUFFICIENT_CREDITS in blockers means the organization cannot afford this audience.',
          });
        }

        if (params.campaign_id === undefined) {
          return err(invalidRequest('kind "sms_resend" needs campaign_id.', 'campaign_id_required', 'campaign_id'));
        }
        const id = encodeURIComponent(params.campaign_id);
        const campaign = projectCampaign(await api.nevApi(`/campaigns/${id}`));
        const status = typeof campaign['status'] === 'string' ? campaign['status'] : undefined;
        const counts = projectSmsResendPreview(await api.nevApi(`/campaigns/${id}/sms/resend-preview`));
        return ok({
          kind: params.kind,
          campaign: { id: params.campaign_id, name: campaign['name'], status, channel: campaign['channel'] },
          ...counts,
          resend_allowed: status !== undefined && RESENDABLE_STATES.has(status),
          cost: 'Not available from the API: each SMS resent is debited credits again; people who opted out since, or without a valid phone, are skipped.',
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
