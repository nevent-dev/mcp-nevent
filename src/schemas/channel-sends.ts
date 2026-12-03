/**
 * Zod validation schemas for the channel send tools (coverage phase 3): the two actions that put a
 * message in front of real people through a channel, and the read-only preview that goes with them.
 *
 *  1. nevent_send_push            — DELETE class: nev-api POST /campaigns/push-broadcasts (push to every app user)
 *  2. nevent_resend_sms           — DELETE class: nev-api POST /campaigns/{id}/sms/resend (re-queue the SMS that failed)
 *  3. nevent_preview_channel_send — READ: nev-api GET /campaigns/push-broadcasts/audience-preview and GET /campaigns/{id}/sms/resend-preview
 *
 * The tenant is never a parameter: nev-api resolves it from the JWT.
 *
 * @module schemas/channel-sends
 */

import { z } from 'zod';
import { campaignIdParam } from './campaign-ops.js';

// ---------------------------------------------------------------------------
// nevent_send_push
// ---------------------------------------------------------------------------

/** nev-api PushBroadcastRequest limits. */
export const PUSH_TITLE_MAX = 65;
export const PUSH_MESSAGE_MAX = 500;
export const PUSH_URL_MAX = 2048;

/**
 * The only in-app destinations nev-api accepts for a broadcast (BroadcastContentValidator): the fixed
 * sections of the app, or the line-up of one event of the organization.
 */
export const PUSH_FIXED_ROUTES = ['/home', '/tickets', '/wallet', '/discover', '/profile', '/agenda', '/map', '/cashless-balance', '/chatbot'] as const;

/** `/event/{24 hex}/lineup`. */
export const PUSH_EVENT_LINEUP_ROUTE = /^\/event\/[a-f0-9]{24}\/lineup$/;

/** A push's merge tags are refused by nev-api: there is no single recipient to personalise for. */
export const PUSH_MERGE_TAG_MARKER = '{{';

/**
 * Input schema for `nevent_send_push`.
 */
export const SendPushSchema = {
  title: z
    .string()
    .trim()
    .min(1)
    .max(PUSH_TITLE_MAX)
    .describe(`Title of the notification, up to ${PUSH_TITLE_MAX} characters. No {{merge tags}}: it is one identical message for every recipient.`),
  message: z
    .string()
    .trim()
    .min(1)
    .max(PUSH_MESSAGE_MAX)
    .describe(`Text of the notification, up to ${PUSH_MESSAGE_MAX} characters. No {{merge tags}}.`),
  deeplink: z
    .string()
    .refine((v) => (PUSH_FIXED_ROUTES as readonly string[]).includes(v) || PUSH_EVENT_LINEUP_ROUTE.test(v), {
      message: `Must be one of ${PUSH_FIXED_ROUTES.join(', ')} or /event/{eventId}/lineup`,
    })
    .optional()
    .describe(`Optional screen of the app opened when the notification is tapped: ${PUSH_FIXED_ROUTES.join(', ')}, or /event/{eventId}/lineup for an event of this organization. Cannot be combined with external_url.`),
  external_url: z
    .string()
    .trim()
    .url()
    .max(PUSH_URL_MAX)
    .refine((v) => v.startsWith('https://'), { message: 'Must be an https:// address' })
    .optional()
    .describe('Optional web page opened when the notification is tapped (https, public domain). Cannot be combined with deeplink.'),
  image_url: z
    .string()
    .trim()
    .url()
    .max(PUSH_URL_MAX)
    .refine((v) => v.startsWith('https://'), { message: 'Must be an https:// address' })
    .optional()
    .describe('Optional image of the notification (https). Nevent only accepts images hosted on its own storage; use the image upload tool first.'),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true to send, and only after the user has explicitly agreed to THIS exact notification (read them the title, the text and the number of people it reaches). ' +
      'Without it nothing is sent and the tool answers with the audience size, the content and what would happen.'
    ),
  confirmation_token: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      'The confirmation_token returned by the preview (the first call without confirmed), unchanged. Required together with confirmed=true: a confirmed call without it, with an expired one (10 minutes), or whose parameters / audience / counts no longer match the preview does not send and answers a new preview.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_resend_sms
// ---------------------------------------------------------------------------

/** Which of the campaign's undelivered SMS to send again. */
export const SMS_RESEND_TARGETS = ['FAILED', 'UNDELIVERED_STUCK'] as const;
export type SmsResendTarget = (typeof SMS_RESEND_TARGETS)[number];

/**
 * Input schema for `nevent_resend_sms`.
 */
export const ResendSmsSchema = {
  campaign_id: campaignIdParam,
  target: z
    .enum(SMS_RESEND_TARGETS)
    .describe(
      'FAILED: the SMS the operator reported as failed. ' +
      'UNDELIVERED_STUCK: the SMS that stayed QUEUED for more than one hour and never left Nevent.'
    ),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true to resend, and only after the user has explicitly agreed to resend THAT campaign\'s SMS (tell them how many and that each one costs credits again). ' +
      'Without it nothing is sent and the tool answers with the counts and what would happen.'
    ),
  confirmation_token: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      'The confirmation_token returned by the preview (the first call without confirmed), unchanged. Required together with confirmed=true: a confirmed call without it, with an expired one (10 minutes), or whose parameters / audience / counts no longer match the preview does not send and answers a new preview.'
    ),
};

// ---------------------------------------------------------------------------
// nevent_preview_channel_send
// ---------------------------------------------------------------------------

export const CHANNEL_PREVIEW_KINDS = ['push_broadcast', 'sms_resend'] as const;
export type ChannelPreviewKind = (typeof CHANNEL_PREVIEW_KINDS)[number];

/**
 * Input schema for `nevent_preview_channel_send`.
 */
export const PreviewChannelSendSchema = {
  kind: z
    .enum(CHANNEL_PREVIEW_KINDS)
    .describe(
      'push_broadcast: how many people a push to the whole app would reach, and whether it can be sent right now. ' +
      'sms_resend: how many SMS of one campaign failed or got stuck and could be resent (needs campaign_id).'
    ),
  campaign_id: campaignIdParam.optional().describe('Only for kind "sms_resend": the campaign whose SMS to count.'),
};
