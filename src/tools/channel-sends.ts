/**
 * Channel sends (coverage phase 3): the two actions that put a message in front of real people.
 *
 *  1. nevent_send_push  — DELETE class: push notification to EVERY user of the organization's app
 *  2. nevent_resend_sms — DELETE class: send again the SMS of a finished campaign that failed or got stuck
 *
 * Both are DELETE class (FULL mode only), never in the bearer-passthrough write allow-list, and need a
 * mandatory confirmation with a preview token (confirmation-token.ts): the first call without `confirmed`
 * sends nothing and answers with the audience, the content and what it costs, plus a `confirmation_token`
 * bound to tenant, user, tool, parameters and the facts shown; executing needs `confirmed: true` AND that
 * token. The facts (audience, counts) are read again on the confirmed call and the token is refused, with a
 * fresh preview, when anything differs, is missing or older than 10 minutes. The read-only counterpart is
 * `nevent_preview_channel_send` (channel-preview.ts).
 *
 * A request that times out or fails at the network / 5xx level answers `outcome_unknown`: it may have gone
 * out, so the model must check before retrying. The push Idempotency-Key is derived from the token, so a
 * retried confirmed call with the same token reuses the key and nev-api replays the first answer.
 *
 * ## Endpoints (nev-api CampaignRestController, verified on origin/development)
 *
 * | tool        | endpoint                                          | role check / notes |
 * |-------------|---------------------------------------------------|--------------------|
 * | send_push   | GET  /campaigns/push-broadcasts/audience-preview  | ADMIN / OWNER / SUPERADMIN + `MODULE_SUPERAPP` plan capability; never takes the cooldown lock |
 * |             | POST /campaigns/push-broadcasts                   | same; REQUIRES an `Idempotency-Key` header; 202 `{campaignId, candidateUsers, status}`; 429 `broadcast_rate_limited` `{blocker, retryAfterSeconds}`; audience is always ALL_APP_USERS (no segment) |
 * | resend_sms  | GET  /campaigns/{id}/sms/resend-preview           | ADMIN / OWNER / SUPERADMIN; campaign of the caller's tenant (404 otherwise); `{failedCount, stuckQueuedCount}` |
 * |             | POST /campaigns/{id}/sms/resend                   | same; body `{target}`; campaign must be EXECUTED or STOPPED (409); 200 `{enqueued, skipped}`; credits are debited again |
 *
 * `skipped` of a resend also counts the recipients a 24-hour duplicate guard (Redis, key campaign + phone, `CampaignDedupGuard`) removes,
 * so a resend soon after the original send can skip many of the FAILED ones.
 *
 * ## Cost
 *
 * Neither preview answers an amount. The push preview reports `INSUFFICIENT_CREDITS` as a blocker when the
 * organization cannot afford the audience; the SMS preview only counts. The confirmation therefore shows the
 * recipient count and says credits are debited per message, instead of inventing a price.
 *
 * @module tools/channel-sends
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, asRecord } from './read-support.js';
import { writeAnnotations, confirmationRequired, auditAction, projectCampaign, unknownOutcomeError } from './ops-support.js';
import { evaluateConfirmation } from './confirmation-token.js';
import { projectPushPreview, projectSmsResendPreview } from './channel-projections.js';
import {
  SendPushSchema,
  ResendSmsSchema,
  PUSH_MERGE_TAG_MARKER,
  PUSH_MESSAGE_MAX,
} from '../schemas/channel-sends.js';

/** Campaign states from which nev-api accepts an SMS resend. */
const RESENDABLE_STATES = new Set(['EXECUTED', 'STOPPED']);

/**
 * Register the two channel send tools.
 *
 * @param server       - The `McpServer` instance to register the tools on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerChannelSendTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  // -------------------------------------------------------------------------
  // nevent_send_push
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_send_push',
    'Send a push notification NOW to EVERY user of the organization\'s mobile app. There is no segment, no schedule and no test send: the audience is always the whole app user base and the notification cannot be recalled. It is a two-step send: FIRST call without confirmed (sends nothing; returns the audience size, the content, what would happen and a confirmation_token), show that to the user, and only after they explicitly agree to THIS notification (title, text and number of recipients) call again with the same parameters, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the audience or any parameter changed; a confirmed call without a token never sends). If the request times out the outcome is UNKNOWN: check nevent_get_campaign_metrics / nevent_preview_channel_send before retrying, never retry blindly. Nevent allows one broadcast at a time with a cooldown and hourly / daily limits, and needs enough credits (each recipient is debited): when it is blocked the answer says why and when to retry. Title up to 65 characters, text up to 500, no {{merge tags}}; the tap can open one app screen (deeplink) or one web page (external_url), not both; images must be hosted by Nevent. To count the audience without sending use nevent_preview_channel_send. To push to a segment use a campaign (nevent_create_campaign) instead. Needs the app (Super App) module in the plan. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: notificación push, envío push masivo a toda la app, mensaje a los usuarios de la app (Comunicaciones > Push).',
    SendPushSchema,
    writeAnnotations('Send push to all app users', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_send_push');
      if (denied) return err(denied);

      if (params.title.includes(PUSH_MERGE_TAG_MARKER) || params.message.includes(PUSH_MERGE_TAG_MARKER)) {
        return err(invalidRequest('A broadcast cannot contain {{merge tags}}: it is the same message for everyone. Write the text without them.', 'merge_tags_not_allowed', 'message'));
      }
      if (params.deeplink !== undefined && params.external_url !== undefined) {
        return err(invalidRequest('Choose one destination for the tap: deeplink (an app screen) or external_url (a web page), not both.', 'destination_conflict', 'external_url'));
      }

      try {
        const preview = projectPushPreview(await api.nevApiGet('/campaigns/push-broadcasts/audience-preview'));
        const audience = typeof preview['audience_size'] === 'number' ? preview['audience_size'] : 0;
        const blockers = preview['blockers'] as string[];
        if (blockers.length > 0) {
          return err(
            invalidRequest(
              `NOTHING WAS SENT. A push to the whole app cannot go out right now: ${blockers.join(', ')}. ` +
                `(INSUFFICIENT_CREDITS means the organization cannot afford ${audience} recipients; any other code is the cooldown after the last broadcast or a rate limit.) ` +
                `Last broadcast: ${String(preview['last_broadcast_at'] ?? 'none')}. Tell the user and try again later; do not retry in a loop.`,
              'push_blocked'
            )
          );
        }
        if (audience === 0) {
          return err(invalidRequest('NOTHING WAS SENT. The app has no users who can receive a push yet.', 'empty_audience'));
        }

        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_send_push',
          params: { title: params.title, message: params.message, deeplink: params.deeplink, external_url: params.external_url, image_url: params.image_url },
          facts: { audience, app: preview['app'] },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
          change: { fact: 'audience', describe: (from, to) => `la audiencia ha cambiado (${from} → ${to})` },
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'send_push',
              `a push notification is sent IMMEDIATELY to ALL ${audience} users of the organization's app (the whole user base: no segment, no test) and cannot be recalled. Each recipient is debited credits (the amount is not shown by the API; the organization has enough). After it goes out, Nevent blocks further broadcasts for a cooldown.`,
              {
                recipients: audience,
                app: preview['app'],
                counted_at: preview['counted_at'],
                last_broadcast_at: preview['last_broadcast_at'],
                title: params.title,
                message: params.message,
                ...(params.deeplink !== undefined ? { opens_app_screen: params.deeplink } : {}),
                ...(params.external_url !== undefined ? { opens_web_page: params.external_url } : {}),
                ...(params.image_url !== undefined ? { image: params.image_url } : {}),
              },
              { stringMax: PUSH_MESSAGE_MAX, confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }

        const body = {
          pushTitle: params.title,
          message: params.message,
          ...(params.image_url !== undefined ? { pushImageUrl: params.image_url } : {}),
          ...(params.deeplink !== undefined ? { pushDeeplink: params.deeplink } : {}),
          ...(params.external_url !== undefined ? { pushExternalUrl: params.external_url } : {}),
        };
        // nev-api requires the key and replays the first answer for a repeated key with the same body. The key
        // comes from the verified MAC of the confirmation token, so a retry of the same confirmed call reuses it (a model retrying
        // after a client timeout cannot send a second broadcast).
        let accepted: Record<string, unknown>;
        try {
          const result = await api.nevApi('POST', '/campaigns/push-broadcasts', body, undefined, { 'Idempotency-Key': decision.idempotencyKey });
          accepted = asRecord(result.data);
        } catch (sendFailure) {
          const unknown = unknownOutcomeError(sendFailure, 'The push notification', 'nevent_get_campaign_metrics / nevent_preview_channel_send (last broadcast)');
          if (unknown) return err(unknown);
          throw sendFailure;
        }
        auditAction('nevent_send_push', { campaignId: accepted['campaignId'], recipients: accepted['candidateUsers'], status: accepted['status'] });
        return ok({
          done: true,
          campaign_id: accepted['campaignId'],
          recipients: accepted['candidateUsers'],
          status: accepted['status'],
          note: 'Accepted and queued: it is delivered to the devices over the next minutes. Follow it with nevent_get_campaign_metrics.',
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // nevent_resend_sms
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_resend_sms',
    'Send again the SMS of a FINISHED campaign (EXECUTED or STOPPED) that did not arrive: target FAILED (the operator reported them as failed) or UNDELIVERED_STUCK (they stayed queued for more than an hour). It does not touch the SMS that were delivered. It is a two-step send: FIRST call without confirmed (sends nothing; returns the campaign, the count, what would happen and a confirmation_token), show that to the user, and only after they explicitly agree to resend THAT named campaign\'s SMS (tell them how many) call again with the same parameters, confirmed=true and that confirmation_token (valid 10 minutes; refused with a new preview if the count or the campaign state changed; a confirmed call without a token never sends). Every SMS resent is debited credits again; people who opted out since the original send, without a valid phone number, or already sent to by this campaign in the last 24 hours (a duplicate guard) are skipped, so fewer than the count may go out (the answer says how many were queued and skipped). Resending is not undoable. If the request times out the outcome is UNKNOWN: check nevent_get_campaign_metrics and nevent_preview_channel_send (sms_resend counts) before retrying, never retry blindly. To see the counts without sending use nevent_preview_channel_send. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: reenviar SMS, SMS fallidos, SMS no entregados, reintentar envío de SMS (Comunicaciones > Campañas > SMS).',
    ResendSmsSchema,
    writeAnnotations('Resend failed SMS', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_resend_sms');
      if (denied) return err(denied);

      const id = encodeURIComponent(params.campaign_id);
      try {
        const campaign = projectCampaign(await api.nevApiGet(`/campaigns/${id}`));
        const status = typeof campaign['status'] === 'string' ? campaign['status'] : undefined;
        if (status === undefined || !RESENDABLE_STATES.has(status)) {
          return err(invalidRequest(`SMS can only be resent for a campaign that has finished sending (EXECUTED or STOPPED); this one is ${status ?? 'in an unknown state'}.`, 'campaign_not_resendable', 'campaign_id'));
        }
        const counts = projectSmsResendPreview(await api.nevApiGet(`/campaigns/${id}/sms/resend-preview`));
        const count = Number(params.target === 'FAILED' ? counts['failed'] : counts['stuck_queued']) || 0;
        if (count === 0) {
          return ok({
            done: true,
            nothing_to_resend: true,
            campaign_id: params.campaign_id,
            target: params.target,
            counts,
            message: `The campaign has no ${params.target === 'FAILED' ? 'failed' : 'stuck queued'} SMS to resend.`,
          });
        }

        const decision = evaluateConfirmation({
          dataClient,
          tool: 'nevent_resend_sms',
          params: { campaign_id: params.campaign_id, target: params.target },
          facts: { campaign_status: status, target: params.target, count },
          confirmed: params.confirmed,
          confirmationToken: params.confirmation_token,
          change: { fact: 'count', describe: (from, to) => `el recuento de SMS a reenviar ha cambiado (${from} → ${to})` },
        });
        if (decision.status === 'refused') return err(invalidRequest(decision.message, decision.code));
        if (decision.status === 'preview') {
          return err(
            confirmationRequired(
              'confirmed',
              'resend_sms',
              `${count} SMS of this campaign are sent AGAIN to real phones and cannot be recalled. Each one is debited credits again (the amount is not shown by the API). People who opted out since, or without a valid phone number, are skipped, so fewer may actually go out.`,
              { campaign_id: params.campaign_id, campaign: campaign['name'], status, channel: campaign['channel'], target: params.target, sms_to_resend: count, counts },
              { confirmationToken: decision.token, ...(decision.notice !== undefined ? { notice: decision.notice } : {}) }
            )
          );
        }

        let result: Record<string, unknown>;
        try {
          result = asRecord((await api.nevApi('POST', `/campaigns/${id}/sms/resend`, { target: params.target })).data);
        } catch (sendFailure) {
          const unknown = unknownOutcomeError(sendFailure, 'The SMS resend', 'nevent_get_campaign_metrics and nevent_preview_channel_send (sms_resend counts)');
          if (unknown) return err(unknown);
          throw sendFailure;
        }
        auditAction('nevent_resend_sms', { campaignId: params.campaign_id, target: params.target, enqueued: result['enqueued'], skipped: result['skipped'] });
        return ok({
          done: true,
          campaign_id: params.campaign_id,
          target: params.target,
          queued: result['enqueued'],
          skipped: result['skipped'],
          note: 'Queued for sending; they are delivered over the next minutes. skipped = people who opted out since, without a valid phone, or already sent to this campaign in the last 24 hours (duplicate guard). Check the delivery with nevent_get_campaign_metrics.',
        });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
