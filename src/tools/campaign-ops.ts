/**
 * Campaign actions (coverage phase 2).
 *
 *  1. nevent_campaign_action — pause, cancel, reschedule, clone, stop (WRITE side effects, DELETE class)
 *
 * ## Endpoints (nev-api CampaignRestController, verified on origin/development)
 *
 * | action     | endpoint                                  | roles                     |
 * |------------|-------------------------------------------|---------------------------|
 * | pause      | POST /campaigns/{id}/actions/pause        | ADMIN, OWNER, SUPERADMIN  |
 * | cancel     | POST /campaigns/{id}/actions/cancel       | ADMIN, OWNER, SUPERADMIN  |
 * | reschedule | POST /campaigns/{id}/actions/reschedule   | ADMIN, OWNER, SUPERADMIN  |
 * | clone      | POST /campaigns/{id}/actions/clone        | ADMIN, OWNER, SUPERADMIN  |
 * | stop       | POST /campaigns/{id}/actions/stop         | ADMIN, OWNER, SUPERADMIN  |
 *
 * Tenant isolation: every facade method compares the campaign's tenant with the one of the JWT
 * and answers 404 for another organization's campaign (stop has a documented SUPERADMIN
 * cross-tenant bypass that this tool never uses: it sends no tenant).
 *
 * ## Why reschedule needs confirmation
 *
 * Rescheduling a PAUSED campaign puts it back on SCHEDULED (a resume), so it WILL be sent at the
 * new time. `enable` (resume without a new time) is not exposed: a paused campaign is resumed by
 * rescheduling it, which forces the user to name the send time.
 *
 * @module tools/campaign-ops
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { WriteApi } from '../clients/write-api.js';
import { ok, err, checkMode } from './helpers.js';
import { explainError, invalidRequest, pick } from './read-support.js';
import {
  writeAnnotations,
  confirmationRequired,
  projectCampaign,
  projectStateChange,
  auditAction,
} from './ops-support.js';
import {
  CampaignActionSchema,
  CAMPAIGN_ACTIONS_NEEDING_CONFIRMATION,
  type CampaignAction,
} from '../schemas/campaign-ops.js';

/** Effect of each confirmed action, shown to the user before they agree. */
const CONSEQUENCE: Readonly<Record<CampaignAction, string>> = {
  pause: 'the campaign is put on hold and nothing is sent until it is rescheduled.',
  clone: 'a copy is created as a new draft; nothing is sent.',
  cancel: 'the campaign is cancelled and will never be sent. This cannot be undone: it would have to be created or cloned again.',
  stop: 'the campaign stops sending right now. Messages already delivered cannot be recalled and the campaign cannot be resumed.',
  reschedule:
    'the campaign gets a new send time. Both the current and the new send time shown here are UTC (Madrid is UTC+1 in winter and UTC+2 in summer): tell the user the new time in UTC or converted, saying which. If it is PAUSED it goes back to SCHEDULED and WILL be sent to its audience at that time.',
};

/** Params only some actions accept, with the actions that accept them. */
const PARAM_ACTIONS: Readonly<Record<string, readonly CampaignAction[]>> = {
  scheduled_time: ['reschedule'],
  name: ['clone'],
  reason: ['stop'],
};

/**
 * Register the campaign action tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerCampaignOpsTools(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new WriteApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_campaign_action',
    'Act on a campaign that already exists, one action at a time. pause: hold a SCHEDULED campaign. cancel: cancel a SCHEDULED or PAUSED campaign so it is never sent. reschedule: new send time for a SCHEDULED or PAUSED campaign (a PAUSED one is put back on SCHEDULED and WILL be sent: this is also how to resume a paused campaign). clone: copy a campaign as a new DRAFT (optional name). stop: halt a campaign that is sending right now; what was already sent cannot be recalled. cancel, stop and reschedule change what real contacts receive: they need confirmed=true, which you may only set after the user explicitly agreed to that action on that campaign; the first call without it changes nothing and returns what would happen and the campaign data to show them. nev-api refuses actions that do not fit the campaign status (409 / 422) and says why. To create or send a campaign use nevent_create_campaign and nevent_schedule_campaign. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: pausar, cancelar, reprogramar, duplicar / clonar, detener un envío o campaña (Mis campañas).',
    CampaignActionSchema,
    writeAnnotations('Campaign action (pause, cancel, reschedule, clone, stop)', { destructive: true, openWorld: true }),
    async (params) => {
      const denied = checkMode('nevent_campaign_action');
      if (denied) return err(denied);

      const action: CampaignAction = params.action;
      for (const [name, actions] of Object.entries(PARAM_ACTIONS)) {
        if ((params as Record<string, unknown>)[name] !== undefined && !actions.includes(action)) {
          return err(
            invalidRequest(`"${name}" only applies to action ${actions.map((a) => `"${a}"`).join(' / ')}, not "${action}".`, 'param_not_applicable', name)
          );
        }
      }
      let scheduledTime: string | undefined;
      if (action === 'reschedule') {
        if (params.scheduled_time === undefined) {
          return err(invalidRequest('Action "reschedule" needs scheduled_time (ISO 8601).', 'scheduled_time_required', 'scheduled_time'));
        }
        const when = new Date(params.scheduled_time);
        if (Number.isNaN(when.getTime()) || when.getTime() <= Date.now()) {
          return err(
            invalidRequest(
              `scheduled_time must be in the future (got "${params.scheduled_time}", now is ${new Date().toISOString()}).`,
              'scheduled_time_in_past',
              'scheduled_time'
            )
          );
        }
        // nev-api binds a local date-time with no offset: send the instant in UTC.
        scheduledTime = when.toISOString();
      }

      const id = encodeURIComponent(params.campaign_id);
      try {
        if (CAMPAIGN_ACTIONS_NEEDING_CONFIRMATION.has(action) && params.confirmed !== true) {
          // Read the campaign first: a wrong id fails here (404) instead of after the user agreed,
          // and the model gets the facts to show them.
          const current = projectCampaign(await api.nevApiGet(`/campaigns/${id}`));
          return err(
            confirmationRequired('confirmed', action, CONSEQUENCE[action], {
              ...pick(current, ['id', 'name', 'status', 'channel', 'scheduledTime']),
              ...(scheduledTime !== undefined ? { newScheduledTime: scheduledTime, timesAreUtc: true } : {}),
            })
          );
        }

        let result: Record<string, unknown>;
        switch (action) {
          case 'pause':
            result = projectStateChange((await api.nevApi('POST', `/campaigns/${id}/actions/pause`)).data);
            break;
          case 'cancel':
            result = { campaign: projectCampaign((await api.nevApi('POST', `/campaigns/${id}/actions/cancel`)).data) };
            break;
          case 'reschedule':
            result = {
              campaign: projectCampaign(
                (await api.nevApi('POST', `/campaigns/${id}/actions/reschedule`, { scheduledTime })).data
              ),
            };
            break;
          case 'clone':
            result = {
              campaign: projectCampaign(
                (await api.nevApi('POST', `/campaigns/${id}/actions/clone`, params.name !== undefined ? { name: params.name } : undefined)).data
              ),
            };
            break;
          case 'stop':
            result = projectStateChange(
              (await api.nevApi('POST', `/campaigns/${id}/actions/stop`, params.reason !== undefined ? { reason: params.reason } : undefined)).data
            );
            break;
        }

        auditAction('nevent_campaign_action', { action, campaignId: params.campaign_id });
        return ok({ action, campaign_id: params.campaign_id, done: true, ...result });
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
