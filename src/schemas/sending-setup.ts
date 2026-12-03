/**
 * Zod validation schema for the sending-setup tool (coverage phase 3).
 *
 *  1. nevent_sending_setup — READ: nev-api GET /sender-identities[/campaign-options], /sending-domains[/{id}]
 *
 * Configuration only (who the e-mails are sent as, and the state of the domains behind it): no recipients,
 * nothing that creates, verifies or retires a sender or a domain. The tenant is never a parameter.
 *
 * @module schemas/sending-setup
 */

import { z } from 'zod';

export const SENDING_SETUP_VIEWS = ['senders', 'domains', 'domain', 'campaign_options'] as const;
export type SendingSetupView = (typeof SENDING_SETUP_VIEWS)[number];

/** Sending-domain ids are Mongo ObjectIds; the pattern only keeps path-breaking characters out. */
const sendingDomainId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Must be a sending domain ID');

/**
 * Input schema for `nevent_sending_setup`.
 */
export const SendingSetupSchema = {
  view: z
    .enum(SENDING_SETUP_VIEWS)
    .optional()
    .describe(
      'senders (default): the sender identities (name, from address, reply-to) and their state; the default one is flagged. ' +
      'domains: the sending domains with their verification state (SES, DKIM, MAIL FROM) and what blocks them. ' +
      'domain: one domain in full, with its DNS records and what each one should say (needs domain_id). ' +
      'campaign_options: the senders a campaign can be sent with, whether each can be chosen and what blocks it.'
    ),
  domain_id: sendingDomainId.optional().describe('Only for view "domain": the ID of the sending domain, from view "domains".'),
};
