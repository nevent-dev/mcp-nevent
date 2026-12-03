/**
 * Campaign action tools for the Nevent MCP Server (NEV-1585).
 *
 * Registers 2 write/admin tools that interact with nev-api campaign endpoints:
 *
 *  1. nevent_create_campaign  — Create a campaign in DRAFT state
 *  2. nevent_schedule_campaign — Schedule a DRAFT campaign for future delivery
 *
 * ## reply_to support (NEV-1671)
 *
 * `nevent_create_campaign` exposes an optional `reply_to` parameter that maps
 * to the backend `CampaignDraftRequest.replyTo` field. When provided it is
 * included in the POST body as `replyTo`; when absent the field is omitted
 * entirely (never sent as null or undefined).
 *
 * Backend cascade (AWSSESClient.resolveReplyToAddresses):
 *   campaign.replyTo > tenant.emailSendingSettings.replyTo > fromEmail
 *
 * ## Guardrails
 *
 * ### nevent_create_campaign
 * - Status is ALWAYS hardcoded to "DRAFT". The agent cannot create a campaign
 *   in any other state, preventing direct sends.
 * - Rate limit: maximum 5 campaigns per hour per tenant (in-memory window).
 *   The rate limit counter is incremented AFTER a successful API call to avoid
 *   penalising the tenant for network or validation errors.
 * - Rate limit key uses a SHA-256 hash of the JWT token's tail (16 chars) to
 *   avoid storing raw credential substrings in memory.
 * - Structured audit log on every successful creation.
 * - WRITE operation: blocked only when the server runs in READ_ONLY mode
 *   (server-wide self-hosting setting). The caller also needs the Admin or
 *   Owner role in Nevent, enforced by nev-api.
 *
 * ### nevent_schedule_campaign
 * - Requires `confirmed: true` (schema-level literal, rejected by Zod before
 *   the handler runs) — explicit confirmation gate.
 * - Validates that `scheduled_time` is strictly in the future.
 * - Verifies the campaign is in DRAFT status before scheduling.
 * - Structured audit log on every successful schedule.
 * - DELETE-equivalent (irreversible once sent): blocked unless the server runs
 *   in FULL mode (server-wide setting). The caller also needs the Admin or
 *   Owner role in Nevent, enforced by nev-api.
 *
 * ## nev-api integration
 *
 * Both tools call nev-api (NOT nev-data-api) using the JWT token stored on
 * the DataClient, accessed via `dataClient.getJwtToken()` (public accessor
 * added to BaseClient in commit abb06b0):
 * ```ts
 * const jwtToken = dataClient.getJwtToken();
 * ```
 *
 * @module tools/campaign-actions
 */

import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import {
  ok, err, toErrorEnvelope, checkMode, senderIneligibleEnvelope, campaignSenderUnavailableEnvelope,
} from './helpers.js';
import { TIMEOUTS } from '../config/timeouts.js';
import { CreateCampaignSchema, ScheduleCampaignSchema, QuoteCampaignSchema, CHANNEL_ALIAS_MAP } from '../schemas/campaign-actions.js';
import { logger } from '../logger.js';

// ---------------------------------------------------------------------------
// Rate limiter (in-memory, per-tenant, sliding window)
// ---------------------------------------------------------------------------

/** Window size in milliseconds — 1 hour. */
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** Maximum campaign creations allowed per tenant per rate limit window. */
const RATE_LIMIT_MAX_CAMPAIGNS = 5;

/** In-memory rate limit state: rateLimitKey → { count, windowStart }. */
const rateLimits = new Map<string, { count: number; windowStart: number }>();

/**
 * Check whether a rate limit key is still below the per-window maximum.
 *
 * Does NOT increment the counter — call `incrementRateLimit` only after a
 * successful API call to avoid penalising tenants for failed requests.
 *
 * @param key — The rate limit key (tenant ID or session-derived hash).
 * @returns `true` if a new creation would be within limits.
 */
function isWithinRateLimit(key: string): boolean {
  const now = Date.now();
  const entry = rateLimits.get(key);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    return true;
  }

  return entry.count < RATE_LIMIT_MAX_CAMPAIGNS;
}

/**
 * Increment the rate limit counter for the given key.
 *
 * Starts a new window if no entry exists or the existing window has expired.
 * Should be called only after a successful API response.
 *
 * @param key — The rate limit key to increment.
 */
function incrementRateLimit(key: string): void {
  const now = Date.now();
  const entry = rateLimits.get(key);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimits.set(key, { count: 1, windowStart: now });
  } else {
    entry.count++;
  }
}

// ---------------------------------------------------------------------------
// Campaign API types
// ---------------------------------------------------------------------------

/** Minimal shape of a campaign record from nev-api. */
interface CampaignRecord {
  /** Unique campaign identifier assigned by nev-api. */
  id: string;
  /** Human-readable campaign name. */
  name: string;
  /** Current lifecycle status. */
  status: string;
  /** Delivery channel. */
  channel?: string;
  /** Tenant owning this campaign. */
  tenantId?: string;
  /** ISO 8601 creation timestamp. */
  createdAt?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register campaign action tools on the MCP server.
 *
 * Both tools call nev-api directly (not nev-data-api) because campaign
 * lifecycle management is owned by the core API service. They share the JWT
 * token from the provided `dataClient` instance via `dataClient.getJwtToken()`.
 *
 * Parameter order follows the convention of the other Sprint 2 tools:
 * (server, dataClient, neventApiUrl).
 *
 * @param server       - The `McpServer` instance to register tools on.
 * @param dataClient   - The session's `DataClient` (used for JWT token access).
 * @param neventApiUrl - Base URL of nev-api, e.g. `https://api.nevent.es`.
 */
export function registerCampaignActionTools(
  server: McpServer,
  dataClient: DataClient,
  neventApiUrl: string
): void {

  // -------------------------------------------------------------------------
  // Tool 1: nevent_create_campaign
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_create_campaign',
    'Create a new campaign draft (email, SMS, WhatsApp, push, or multi-channel). PREREQUISITES: call nevent_list_segments to get the target segment_id, and nevent_list_templates to get the template_id. The campaign is always created in DRAFT status — no messages are sent. After creation, call nevent_schedule_campaign to schedule delivery. For EMAIL_ONLY (and email multi-channel): email_subject is required. For SMS_ONLY/WHATSAPP_ONLY/PUSH_ONLY and multi-channel involving those: message is required. Optional fields: from_name, preview_text, template_id, segment_ids, utm_source/medium/campaign/content/term/custom_params, reply_to (email address for reply routing — useful when replies should go to a different mailbox than the From address), sender_identity_id (the sender to send the email campaign with; list the eligible ones and the default with nevent_get_sending_profile; omitted = the organization\'s default sender; a sender that is not eligible is refused with sender_unavailable). Always confirm the segment audience count with the user before scheduling. Also known as: crear campaña / envío / newsletter (borrador).',
    CreateCampaignSchema,
    { title: 'Create campaign draft', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async (params) => {
      // --- Operation mode guard ---
      const denied = checkMode('nevent_create_campaign');
      if (denied) return err(denied);

      // --- Resolve channel alias to canonical nev-api enum value (NEV-1669) ---
      // Legacy aliases EMAIL/SMS/WHATSAPP are mapped to their _ONLY counterparts.
      const resolvedChannel: string = CHANNEL_ALIAS_MAP[params.channel] ?? params.channel;

      // --- Channel-specific field validation ---
      // Email-bearing channels require a subject line.
      const isEmailChannel =
        resolvedChannel === 'EMAIL_ONLY' ||
        resolvedChannel === 'EMAIL_AND_SMS' ||
        resolvedChannel === 'EMAIL_AND_WHATSAPP';

      // Non-email channels that require a text message body.
      const requiresMessage =
        resolvedChannel === 'SMS_ONLY' ||
        resolvedChannel === 'WHATSAPP_ONLY' ||
        resolvedChannel === 'PUSH_ONLY' ||
        resolvedChannel === 'EMAIL_AND_SMS' ||
        resolvedChannel === 'EMAIL_AND_WHATSAPP' ||
        resolvedChannel === 'PUSH_AND_SMS' ||
        resolvedChannel === 'PUSH_AND_WHATSAPP' ||
        resolvedChannel === 'SMS_AND_WHATSAPP' ||
        resolvedChannel === 'ALL_CHANNELS' ||
        resolvedChannel === 'OMNICHANNEL';

      if (isEmailChannel && !params.email_subject) {
        return err({
          error: {
            type: 'invalid_request',
            message:
              `email_subject is required when channel is ${resolvedChannel}. ` +
              'Provide a non-empty subject line for the campaign.',
            code: 'missing_required_field',
          },
        });
      }

      if (requiresMessage && !params.email_subject && !params.message) {
        // For pure non-email channels, require message; for multi-channel that includes
        // both email and non-email, we let the backend validate message presence.
        const pureNonEmailChannel =
          resolvedChannel === 'SMS_ONLY' ||
          resolvedChannel === 'WHATSAPP_ONLY' ||
          resolvedChannel === 'PUSH_ONLY';
        if (pureNonEmailChannel && !params.message) {
          return err({
            error: {
              type: 'invalid_request',
              message:
                `message is required when channel is ${resolvedChannel}. ` +
                'Provide the message text body for the campaign.',
              code: 'missing_required_field',
            },
          });
        }
      }

      // --- Extract JWT from DataClient ---
      const jwtToken = dataClient.getJwtToken();

      // --- JWT presence check ---
      if (!jwtToken) {
        return err({
          error: {
            type: 'authentication_error',
            message: 'No JWT token available. Ensure you are authenticated with a valid session.',
            code: 'missing_token',
          },
        });
      }

      // --- Build rate limit key ---
      // Use SHA-256 hash of JWT tail to avoid storing raw token bytes in memory.
      const tokenHash = createHash('sha256').update(jwtToken).digest('hex').slice(0, 16);
      const rateLimitKey = dataClient.activeTenantId ?? `session:${tokenHash}`;

      // --- Rate limit check (pre-flight — does NOT increment) ---
      if (!isWithinRateLimit(rateLimitKey)) {
        return err({
          error: {
            type: 'rate_limit_error',
            message:
              `Rate limit exceeded: maximum ${RATE_LIMIT_MAX_CAMPAIGNS} campaigns can be created ` +
              `per hour per tenant. Try again after the ${RATE_LIMIT_WINDOW_MS / 60000}-minute window resets. ` +
              'If you need to create more campaigns, review your automation logic.',
            code: 'rate_limit_exceeded',
          },
        });
      }

      try {
        // --- Build the request payload ---
        // status is ALWAYS "DRAFT" — hardcoded, never from params.
        // channel uses the resolved canonical nev-api enum value (NEV-1669).
        const payload: Record<string, unknown> = {
          name: params.name,
          channel: resolvedChannel,
          status: 'DRAFT',
        };

        if (params.email_subject !== undefined) payload['emailSubject'] = params.email_subject;
        if (params.email_body !== undefined) payload['emailBody'] = params.email_body;
        if (params.preview_text !== undefined) payload['previewText'] = params.preview_text;
        if (params.from_name !== undefined) payload['fromName'] = params.from_name;
        if (params.message !== undefined) payload['message'] = params.message;
        if (params.segment_ids !== undefined && params.segment_ids.length > 0) {
          payload['segmentIds'] = params.segment_ids;
        }
        if (params.template_id !== undefined) payload['templateId'] = params.template_id;

        // --- Build utmTracking object only if at least one UTM field is set (NEV-1669) ---
        const utmTracking: Record<string, unknown> = {};
        if (params.utm_source !== undefined) utmTracking['source'] = params.utm_source;
        if (params.utm_medium !== undefined) utmTracking['medium'] = params.utm_medium;
        if (params.utm_campaign !== undefined) utmTracking['campaign'] = params.utm_campaign;
        if (params.utm_content !== undefined) utmTracking['content'] = params.utm_content;
        if (params.utm_term !== undefined) utmTracking['term'] = params.utm_term;
        if (params.utm_custom_params !== undefined && Object.keys(params.utm_custom_params).length > 0) {
          utmTracking['customParams'] = params.utm_custom_params;
        }
        // Only attach utmTracking to the payload when at least one field is provided.
        if (Object.keys(utmTracking).length > 0) {
          payload['utmTracking'] = utmTracking;
        }

        // --- reply_to → replyTo (NEV-1671) ---
        // Only include in payload when the parameter is present and non-empty.
        // Sending replyTo=undefined or replyTo=null would overwrite the tenant
        // default with a null, which is not the intended behaviour when omitted.
        if (params.reply_to !== undefined) {
          payload['replyTo'] = params.reply_to;
        }

        // --- sender_identity_id → senderIdentityId (nevent-work#323) ---
        // Omitted: nev-api gives the campaign the organization's default sender.
        if (params.sender_identity_id !== undefined) {
          payload['senderIdentityId'] = params.sender_identity_id;
        }

        // --- POST to nev-api ---
        const response = await fetch(`${neventApiUrl}/campaigns`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${jwtToken}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUTS.LONG_MS),
        });

        if (!response.ok) {
          const body = await response.text();
          if (response.status === 409) {
            const senderConflict = campaignSenderUnavailableEnvelope(body);
            if (senderConflict) return err(senderConflict);
          }
          return err({
            error: {
              type: response.status === 403 ? 'authentication_error' : 'api_error',
              message:
                response.status === 403
                  ? 'Access denied. Creating campaigns requires appropriate permissions.'
                  : response.status === 422
                    ? `Validation error from nev-api: ${body}`
                    : `Failed to create campaign: HTTP ${response.status}. ${body}`,
              code: response.status === 403
                ? 'forbidden'
                : response.status === 422
                  ? 'validation_error'
                  : 'api_error',
            },
          });
        }

        const campaign = await response.json() as CampaignRecord;

        // --- Increment rate limit ONLY after successful API call ---
        incrementRateLimit(rateLimitKey);

        // --- Structured audit log ---
        logger.info({
          event: 'campaign_created',
          tool: 'nevent_create_campaign',
          campaignId: campaign.id,
          campaignName: campaign.name,
          channel: campaign.channel ?? params.channel,
          status: campaign.status,
          tenantId: campaign.tenantId ?? rateLimitKey,
        }, 'Campaign created');

        return ok({
          campaign,
          message:
            `Campaign "${campaign.name}" created successfully in DRAFT state. ` +
            `Campaign ID: ${campaign.id}. ` +
            'The campaign is in DRAFT status and will not be sent until explicitly scheduled or launched.',
        });
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 2: nevent_schedule_campaign
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_schedule_campaign',
    'Schedule an existing DRAFT campaign for delivery at a specific ISO-8601 datetime. IMPORTANT: this is a DESTRUCTIVE action — the campaign will be queued for sending to real contacts. You MUST set confirmed=true in the call, which requires explicit user consent. Call nevent_get_campaign first to verify the draft content and recipient segment. scheduled_time must be in the future (ISO-8601, e.g. 2025-06-01T10:00:00Z). The campaign transitions from DRAFT to SCHEDULED status on success. If the sender identity or sending domain is not eligible, nev-api refuses with 409 SENDER_INELIGIBLE and the campaign stays DRAFT: check nevent_get_sending_profile, fix the sender or domain, then schedule again. A scheduled campaign can also be paused later by the same check (status PAUSED, pause code AUTO_PAUSED_SENDER_INELIGIBLE). Also known as: programar / enviar campaña.',
    ScheduleCampaignSchema,
    { title: 'Schedule campaign for delivery', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (params) => {
      // --- Operation mode guard ---
      const denied = checkMode('nevent_schedule_campaign');
      if (denied) return err(denied);

      // Note: params.confirmed is guaranteed to be `true` by z.literal(true)
      // in the schema — Zod rejects any other value before this handler runs.

      // --- Validate scheduled_time is in the future ---
      const scheduledDate = new Date(params.scheduled_time);
      const now = new Date();

      if (isNaN(scheduledDate.getTime())) {
        return err({
          error: {
            type: 'invalid_request',
            message:
              `Invalid scheduled_time: "${params.scheduled_time}" could not be parsed as a valid date. ` +
              'Provide an ISO 8601 datetime string, e.g. "2026-05-01T10:00:00Z".',
            code: 'invalid_date',
          },
        });
      }

      if (scheduledDate <= now) {
        return err({
          error: {
            type: 'invalid_request',
            message:
              `scheduled_time must be in the future. ` +
              `Provided: "${params.scheduled_time}" (${scheduledDate.toISOString()}). ` +
              `Current time: ${now.toISOString()}. ` +
              'Provide a datetime that is at least a few minutes from now.',
            code: 'scheduled_time_in_past',
          },
        });
      }

      // --- Extract JWT ---
      const jwtToken = dataClient.getJwtToken();

      // --- JWT presence check ---
      if (!jwtToken) {
        return err({
          error: {
            type: 'authentication_error',
            message: 'No JWT token available. Ensure you are authenticated with a valid session.',
            code: 'missing_token',
          },
        });
      }

      try {
        // --- Fetch current campaign state from nev-api ---
        const getResponse = await fetch(
          `${neventApiUrl}/campaigns/${encodeURIComponent(params.campaign_id)}`,
          {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${jwtToken}`,
            },
            signal: AbortSignal.timeout(TIMEOUTS.AUTH_MS),
          }
        );

        if (!getResponse.ok) {
          const body = await getResponse.text();
          return err({
            error: {
              type: getResponse.status === 404 ? 'not_found' : 'api_error',
              message:
                getResponse.status === 404
                  ? `Campaign "${params.campaign_id}" not found. Verify the campaign_id is correct.`
                  : getResponse.status === 403
                    ? 'Access denied. You do not have permission to access this campaign.'
                    : `Failed to fetch campaign: HTTP ${getResponse.status}. ${body}`,
              code: getResponse.status === 404
                ? 'campaign_not_found'
                : getResponse.status === 403
                  ? 'forbidden'
                  : 'api_error',
            },
          });
        }

        const existingCampaign = await getResponse.json() as CampaignRecord;

        // --- Verify campaign is in DRAFT status ---
        if (existingCampaign.status !== 'DRAFT') {
          return err({
            error: {
              type: 'invalid_request',
              message:
                `Campaign "${params.campaign_id}" is in "${existingCampaign.status}" status ` +
                'and cannot be scheduled. Only campaigns in DRAFT status can be scheduled. ' +
                (existingCampaign.status === 'SCHEDULED'
                  ? 'The campaign is already scheduled.'
                  : existingCampaign.status === 'SENT'
                    ? 'The campaign has already been sent.'
                    : 'Review the campaign status before attempting to schedule.'),
              code: 'invalid_campaign_status',
            },
          });
        }

        // --- POST to schedule endpoint with scheduledTime ---
        // Backend action pattern: POST /campaigns/{id}/actions/schedule
        // Body: { scheduledTime } only — backend handles status transition internally.
        const schedulePayload: Record<string, unknown> = {
          scheduledTime: params.scheduled_time,
        };

        const scheduleResponse = await fetch(
          `${neventApiUrl}/campaigns/${encodeURIComponent(params.campaign_id)}/actions/schedule`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${jwtToken}`,
            },
            body: JSON.stringify(schedulePayload),
            signal: AbortSignal.timeout(TIMEOUTS.DEFAULT_MS),
          }
        );

        if (!scheduleResponse.ok) {
          const body = await scheduleResponse.text();
          if (scheduleResponse.status === 409) {
            const senderConflict = senderIneligibleEnvelope(body) ?? campaignSenderUnavailableEnvelope(body, 'schedule');
            if (senderConflict) return err(senderConflict);
          }
          return err({
            error: {
              type: scheduleResponse.status === 403 ? 'authentication_error' : 'api_error',
              message:
                scheduleResponse.status === 403
                  ? 'Access denied. Scheduling campaigns requires appropriate permissions.'
                  : scheduleResponse.status === 422
                    ? `Validation error from nev-api when scheduling: ${body}`
                    : `Failed to schedule campaign: HTTP ${scheduleResponse.status}. ${body}`,
              code: scheduleResponse.status === 403
                ? 'forbidden'
                : scheduleResponse.status === 422
                  ? 'validation_error'
                  : 'api_error',
            },
          });
        }

        const updatedCampaign = await scheduleResponse.json() as CampaignRecord;

        // --- Structured audit log ---
        logger.info({
          event: 'campaign_scheduled',
          tool: 'nevent_schedule_campaign',
          campaignId: params.campaign_id,
          campaignName: updatedCampaign.name ?? existingCampaign.name,
          scheduledTime: params.scheduled_time,
          previousStatus: existingCampaign.status,
          newStatus: updatedCampaign.status,
          tenantId: updatedCampaign.tenantId ?? existingCampaign.tenantId,
        }, 'Campaign scheduled');

        return ok({
          campaign: updatedCampaign,
          message:
            `Campaign "${updatedCampaign.name ?? params.campaign_id}" scheduled successfully. ` +
            `It will be sent at ${params.scheduled_time}. ` +
            `Campaign ID: ${params.campaign_id}. Status: ${updatedCampaign.status}.`,
        });
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 3: nevent_quote_campaign (MCP 1.8.0)
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_quote_campaign',
    'Estimate the credit cost and eligible audience of a campaign BEFORE sending it. Read-only pre-flight check against nev-api POST /campaigns/quote — it never debits credits and never sends. Call this after nevent_create_campaign and before nevent_schedule_campaign: scheduling a campaign the tenant cannot afford fails at send time with a 402. Returns cost (credits required), available (credits in the pool), missing (shortfall), recipientCount, affordable (boolean — the gate to check), blocked, unlimited, and an audience block with uniqueAudience, estimatedEligible per channel, eligibleAnyChannel and emailExclusions (no_email / invalid_email / opt_out / unknown). The audience block is null when the estimate could not be computed: a channel mix that combines WhatsApp with another channel (for example EMAIL_AND_WHATSAPP or ALL_CHANNELS), more than 20 segments, a WhatsApp selection too large for the segmentation budget, or a data-api failure/timeout — cost and recipientCount are still valid in that case. A WHATSAPP_ONLY quote IS estimated (by nev-api, with the same eligibility the send applies: consent of the tenant or its descendants, opt-outs, Meta stops and cooldowns, one recipient per phone) and fills extra audience fields: estimatedEligible.whatsapp (recipients that will receive the message), whatsappExclusions (why audience users do NOT receive it, one count per reason) and whatsappConsentSources (list of {tenantId, tenantName, relation SELF|DESCENDANT, recipients}: whose WhatsApp consent authorises the recipients, sending tenant first). Those three are null/absent for every other channel. Use segment_ids from nevent_list_segments; omit them to quote the full addressable audience. Set transactional=true only for genuinely transactional sends (order confirmations, ticket delivery) — it estimates against the TRANSACTIONAL consent mode, which reaches recipients who opted out of marketing. Also known as: presupuesto / coste de un envío.',
    QuoteCampaignSchema,
    { title: 'Quote campaign cost and audience', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      // --- Operation mode guard ---
      // READ operation: quoting is side-effect free, so it works in READ_ONLY mode.
      const denied = checkMode('nevent_quote_campaign');
      if (denied) return err(denied);

      try {
        const jwtToken = dataClient.getJwtToken();
        if (!jwtToken) {
          return err({
            error: {
              type: 'authentication_error',
              message: 'No JWT token available. Authentication is required to quote a campaign.',
              code: 'missing_token',
            },
          });
        }

        // --- Resolve channel alias to canonical nev-api enum value (NEV-1669) ---
        const resolvedChannel: string = CHANNEL_ALIAS_MAP[params.channel] ?? params.channel;

        const payload: Record<string, unknown> = { channel: resolvedChannel };
        if (params.segment_ids !== undefined) {
          payload['segmentIds'] = params.segment_ids;
        }
        // Omitted rather than sent as false: the backend treats null as false
        // already, and an absent key keeps the request shape honest.
        if (params.transactional !== undefined) {
          payload['transactional'] = params.transactional;
        }

        const response = await fetch(`${neventApiUrl}/campaigns/quote`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${jwtToken}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUTS.LONG_MS),
        });

        if (!response.ok) {
          const body = await response.text();
          return err({
            error: {
              type: response.status === 403 ? 'authentication_error' : 'api_error',
              message:
                response.status === 403
                  ? 'Access denied. Quoting a campaign requires ADMIN, OWNER or SUPERADMIN.'
                  : `Failed to quote campaign: HTTP ${response.status}. ${body}`,
              code: response.status === 403 ? 'forbidden' : 'api_error',
            },
          });
        }

        const quote = await response.json();
        return ok(quote);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );
}
