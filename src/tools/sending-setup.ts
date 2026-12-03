/**
 * Sending setup (coverage phase 3, READ).
 *
 *  1. nevent_sending_setup — who the organization's e-mails are sent as (sender identities) and the state of
 *     the domains behind them (sending domains)
 *
 * Sender addresses (`fromEmail`, `replyTo`, and any address quoted in a warning) are masked as `a***@domain` when
 * the session is restricted (see `shouldMaskPersonalData`); the domain stays, which is what matters for the setup.
 *
 * Configuration only. Creating, verifying, activating or retiring a sender or a domain (all the POST / PATCH
 * routes of these controllers, including the test sends) is not exposed.
 *
 * ## Endpoints (nev-api, verified on origin/development)
 *
 * | view             | endpoint                                | role check |
 * |------------------|-----------------------------------------|------------|
 * | senders          | GET /sender-identities                  | class-level OWNER / ADMIN / SUPERADMIN; tenant from the JWT; the default sender is flagged |
 * | domains          | GET /sending-domains                    | same; owned or granted domains |
 * | domain           | GET /sending-domains/{id}               | same; adds the DNS records |
 * | campaign_options | GET /sender-identities/campaign-options | same; blockers meant for Nevent operators are dropped |
 *
 * @module tools/sending-setup
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { shouldMaskPersonalData } from '../call-context.js';
import { ReadApi } from '../clients/read-api.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asArray, capList } from './read-support.js';
import { projectSenderIdentity, projectSendingDomain, projectCampaignSenderOptions, maskEmailsDeep } from './channel-projections.js';
import { SendingSetupSchema, type SendingSetupView } from '../schemas/sending-setup.js';

const VIEW_PARAMS: Readonly<Record<SendingSetupView, readonly string[]>> = {
  senders: [],
  domains: [],
  domain: ['domain_id'],
  campaign_options: [],
};

const LIST_MAX = 50;

/**
 * Register the sending setup tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerSendingSetupTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_sending_setup',
    'Read how the organization sends e-mail. view "senders" (default): the sender identities (display name, from address, reply-to), their state (draft, active, retired), which one is the default and any warnings. view "domains": the sending domains with their verification state (Amazon SES, DKIM, MAIL FROM), what still blocks them and the last check. view "domain" (needs domain_id): one domain with its DNS records and what each should contain. view "campaign_options": the senders a campaign can be sent with, whether each can be chosen and what blocks it (the usual answer to "why can\'t I send from my own domain"). Read-only: it does not verify, activate or change any sender or domain, and sends no test e-mail; that is done in the Nevent admin panel. Scoped to the active tenant by the session JWT. Requires the Admin or Owner role. Also known as: remitente, dominio de envío, dominio propio, DKIM, SPF, DMARC, verificación de dominio, identidad de remitente (Ajustes > Envío de emails). In restricted sessions (the Nevent help bot, read-only clients) the from and reply-to addresses come masked as a***@domain: the domain is shown whole.',
    SendingSetupSchema,
    { title: 'Sending setup', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_sending_setup');
      if (denied) return err(denied);

      const view: SendingSetupView = params.view ?? 'senders';
      const misplaced = rejectInapplicableParams(params, view, VIEW_PARAMS, ['domain_id']);
      if (misplaced) return err(misplaced);

      // Sender addresses are personal data: masked (`a***@domain`) for bearer-passthrough sessions and read-only
      // OAuth clients, and when the session cannot be determined (fail-closed). Admin / Owner sessions see them whole.
      const protect = <T>(out: T): T => (shouldMaskPersonalData() ? maskEmailsDeep(out) : out);

      try {
        switch (view) {
          case 'senders': {
            const rows = capList(asArray(await api.nevApi('/sender-identities')), LIST_MAX, projectSenderIdentity);
            return ok(protect({ view, senders: rows.items, total: rows.total, ...(rows.truncated ? { truncated: true } : {}) }));
          }
          case 'domains': {
            const rows = capList(asArray(await api.nevApi('/sending-domains')), LIST_MAX, (d) => projectSendingDomain(d, false));
            return ok(protect({ view, domains: rows.items, total: rows.total, ...(rows.truncated ? { truncated: true } : {}) }));
          }
          case 'domain': {
            if (params.domain_id === undefined) {
              return err(invalidRequest('View "domain" needs domain_id (from view "domains").', 'domain_id_required', 'domain_id'));
            }
            return ok(protect({ view, domain: projectSendingDomain(await api.nevApi(`/sending-domains/${encodeURIComponent(params.domain_id)}`), true) }));
          }
          case 'campaign_options':
            return ok(protect({ view, ...projectCampaignSenderOptions(await api.nevApi('/sender-identities/campaign-options')) }));
        }
      } catch (caught) {
        return err(explainError(caught));
      }
    }
  );
}
