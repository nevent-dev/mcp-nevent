/**
 * Zod validation schema for `nevent_campaign_action` (nev-api `/campaigns/{id}/actions/*`).
 *
 * One tool with an `action`, never mixing reads: the five actions all change a campaign that
 * already exists. Tenant scope is never a parameter: nev-api resolves it from the JWT and
 * answers a campaign of another organization with 404.
 *
 * @module schemas/campaign-ops
 */

import { z } from 'zod';

/** Campaign ids are Mongo ObjectIds today; the pattern only keeps path-breaking characters out. */
export const campaignIdParam = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a campaign ID')
  .describe('Campaign ID. Get it from nevent_list_campaigns.');

/** Actions of `nevent_campaign_action`. */
export const CAMPAIGN_ACTIONS = ['pause', 'cancel', 'reschedule', 'clone', 'stop'] as const;
export type CampaignAction = (typeof CAMPAIGN_ACTIONS)[number];

/** Actions that need `confirmed: true`: they change what real contacts receive. */
export const CAMPAIGN_ACTIONS_NEEDING_CONFIRMATION: ReadonlySet<CampaignAction> = new Set<CampaignAction>([
  'cancel',
  'stop',
  'reschedule',
]);

/** nev-api CloneRequest and StopCampaignRequest limits are not enforced server-side; keep them sane here. */
export const CAMPAIGN_CLONE_NAME_MAX = 150;
export const CAMPAIGN_STOP_REASON_MAX = 300;

/**
 * Input schema for `nevent_campaign_action`.
 */
export const CampaignActionSchema = {
  campaign_id: campaignIdParam,

  action: z
    .enum(CAMPAIGN_ACTIONS)
    .describe(
      'pause: put a SCHEDULED campaign on hold (nothing is sent until it is rescheduled). ' +
      'cancel: cancel a SCHEDULED or PAUSED campaign so it is never sent (needs confirmed=true). ' +
      'reschedule: set a new send time for a SCHEDULED or PAUSED campaign; a PAUSED campaign goes back to SCHEDULED, i.e. it WILL be sent at that time (needs scheduled_time and confirmed=true). ' +
      'clone: copy a campaign as a new DRAFT (optional name; nothing is sent). ' +
      'stop: halt a campaign that is sending right now so no further messages go out; messages already sent cannot be recalled (optional reason, needs confirmed=true).'
    ),

  scheduled_time: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      'Only for action "reschedule": new send time, ISO 8601 (e.g. "2026-12-20T10:00:00Z" or with an offset). ' +
      'It must be at least a few minutes in the future; nev-api refuses a time that is too close.'
    ),

  name: z
    .string()
    .trim()
    .min(1)
    .max(CAMPAIGN_CLONE_NAME_MAX)
    .optional()
    .describe('Only for action "clone": name of the copy. Without it the copy is called "<original name> (copy)".'),

  reason: z
    .string()
    .trim()
    .min(1)
    .max(CAMPAIGN_STOP_REASON_MAX)
    .optional()
    .describe('Only for action "stop": why the campaign is being stopped (kept in the campaign record). Do not put personal data in it.'),

  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true for actions cancel, stop and reschedule, and only after the user has explicitly agreed to THAT action on THAT campaign. ' +
      'Without it the tool changes nothing and answers with what would happen so you can show it to the user.'
    ),
};
