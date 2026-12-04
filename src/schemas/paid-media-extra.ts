/**
 * Zod validation schemas of the paid media tools added in coverage phase 5. The existing tools
 * (status, health, campaigns, campaign / ad group insights, attribution, ad groups, ads, creative, targeting)
 * stay in `schemas/paid-media.ts`; these cover what they do not.
 *
 *  1. nevent_paid_roas          — READ:  /api/ads/meta/conversions/roas, /conversions/status
 *  2. nevent_paid_audiences     — READ:  /api/ads/{provider}/audiences, /audiences/capability
 *  3. nevent_paid_organic       — READ:  /api/ads/{provider}/organic/capability, /profiles, /profiles/{id}/summary, /posts
 *  4. nevent_get_paid_ad_insights — READ: /api/ads/{provider}/ads/{adId}/insights
 *
 *  5. nevent_sync_ad_audience   — DELETE: POST /api/ads/{provider}/audiences/sync?segmentId=
 *
 * @module schemas/paid-media-extra
 */

import { z } from 'zod';
import { safeId, isoDate } from '../tools/phase5-support.js';

const provider = z.enum(['meta', 'google', 'tiktok']).describe('Ad provider: meta | google | tiktok.');

export const ROAS_VIEWS = ['roas', 'conversions_status'] as const;

/** Input schema for `nevent_paid_roas`. */
export const PaidRoasSchema = {
  view: z
    .enum(ROAS_VIEWS)
    .optional()
    .describe('roas (default): return on ad spend per campaign from Meta\'s conversions (spend, purchases, purchase value, ROAS). conversions_status: whether Meta Conversions are connected and what was sent / discarded / failed in the last 24 hours.'),
  from: isoDate.optional().describe('roas: first day (YYYY-MM-DD). Default: 7 days ago.'),
  to: isoDate.optional().describe('roas: last day (YYYY-MM-DD), inclusive. Default: today.'),
};

/** Input schema for `nevent_paid_audiences`. */
export const PaidAudiencesSchema = {
  provider,
  view: z.enum(['audiences', 'capability']).optional().describe('audiences (default): the Nevent segments synchronised as custom audiences with their state. capability: whether the provider supports audience sync for the organization and what is missing.'),
};

export const ORGANIC_VIEWS = ['capability', 'profiles', 'summary', 'posts'] as const;

/** Input schema for `nevent_paid_organic`. */
export const PaidOrganicSchema = {
  provider: z.enum(['meta']).default('meta').describe('Only meta (Facebook pages) supports organic data today.'),
  view: z.enum(ORGANIC_VIEWS).optional().describe('capability (default): whether organic data is available and connected. profiles: the pages that can be read. summary (needs profile_id): followers, posts and engagement. posts (needs profile_id): the latest 25 posts with reactions, comments and shares.'),
  profile_id: safeId('profile').optional().describe('summary and posts: the id of the page (from the profiles view).'),
};

/** Input schema for `nevent_get_paid_ad_insights`. */
export const PaidAdInsightsSchema = {
  provider,
  ad_id: safeId('ad').describe('Provider ad ID (from nevent_list_paid_ads).'),
  from: isoDate.optional().describe('First day (YYYY-MM-DD). Default: 7 days ago.'),
  to: isoDate.optional().describe('Last day (YYYY-MM-DD), inclusive. Default: today.'),
};

/** Input schema for `nevent_sync_ad_audience`. */
export const SyncAdAudienceSchema = {
  provider,
  segment_id: safeId('segment').describe('The Nevent segment to upload as a custom audience (from nevent_list_segments).'),
  confirmed: z.boolean().optional().describe('Must be true to upload, and only after the user explicitly agreed to send THIS segment\'s contact data to THIS ad provider, having been shown the warning of the preview (data leaves Nevent and cannot be recalled, contacts unsubscribed from e-mail are included, automatic re-sync, their responsibility for consent). Without it nothing is sent and the tool answers with the preview.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview, unchanged. Required together with confirmed=true; valid 10 minutes, single use; refused if the segment size or the audience state changed.'),
};
