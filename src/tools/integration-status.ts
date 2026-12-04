/**
 * Integration status (coverage phase 5, READ): nevent_integration_status.
 *
 * ## Views and endpoints (nev-api, verified on origin/development; all ADMIN/OWNER/SUPERADMIN, tenant from the JWT)
 *
 * | view            | endpoint                                      | notes |
 * |-----------------|-----------------------------------------------|-------|
 * | overview        | GET /tenants/integrations/validated           | `[{providerId, providerName}]`, no credentials |
 * | vivenu          | GET /integrations/vivenu/installation/status  | reads Nevent's own state only (no Vivenu call). 404 = no Vivenu integration |
 * | tixr            | GET /integrations/tixr/installation/status    | same; "no request calls Tixr" |
 * | shopify         | GET /integrations/shopify/installation        | one row per store; no secret in the answer (verified) |
 * | running_syncs   | GET /sync/executions/running/all              | RUNNING executions from the database; may include stale ones after a crash; SUPERADMIN sessions get every tenant, so rows of other tenants are dropped here |
 * | scheduled_syncs | GET /sync/tenant/{tenantId}                   | the tenant is a PATH parameter (nev-api limits non-SUPERADMIN to their own): always the one of the session |
 *
 * ## Not used, and why
 *
 *  - `GET /tenants/integrations[/{providerId}]`: returns the last 4 characters of every API key (`apiKeys[].value`, masked) and each call is
 *    recorded by Nevent as a privileged audit `integration.apikeys.reveal`. A status read must not write that audit line nor see credentials; `/validated` gives the overview.
 *  - `GET /integrations/vivenu/installation` (key name / key id / installation id / webhook url), Tixr groups / classifications / forms (people who set consent),
 *    Shopify `shopDomain`, `GET /sync/executions/tenant/{id}` (unbounded history).
 *  - Every POST / PUT / DELETE of those controllers (full-sync, webhook check -> calls Vivenu, credentials, uninstall, cancel).
 *
 * Projections are allow-lists: no webhook URL, no external ids of the dead-letter queue, no key names, no provider error text beyond a short clip.
 *
 * @module tools/integration-status
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataClient } from '../clients/data-client.js';
import { ReadApi } from '../clients/read-api.js';
import { NeventApiError } from '../clients/base-client.js';
import { ok, err, checkMode } from './helpers.js';
import { READ_ONLY_ANNOTATIONS, explainError, invalidRequest, rejectInapplicableParams, asArray, asRecord, pick, clip } from './read-support.js';
import { num } from './phase5-support.js';
import { confirmationIdentity } from './confirmation-token.js';
import { IntegrationStatusSchema, type IntegrationView } from '../schemas/integrations.js';

const LIST_MAX = 50;

const labelValues = (map: unknown) => Object.entries(asRecord(map)).map(([label, value]) => ({ label, value: num(value) }));

/** `VivenuInstallationStatusDTO` -> health summary without webhook URL or external ids. */
export function projectVivenuStatus(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const dlq = asRecord(r['dlq']);
  const webhook = asRecord(r['webhook']);
  return {
    overall: r['overall'],
    pending_to_apply: r['pendingToApply'],
    key_expires_at: r['keyExpiresAt'] ?? null,
    last_run: pick(r['lastRun'], ['status', 'startedAt', 'finishedAt']),
    entities: asArray(r['entities']).slice(0, LIST_MAX).map((e) => {
      const x = asRecord(e);
      return { entity: x['entity'], up_to_date: x['upToDate'], capture_complete: asRecord(x['capture'])['complete'], projection_complete: asRecord(x['projection'])['complete'], open_dead_letters: asRecord(x['projection'])['dlqOpen'], fresh: asRecord(x['freshness'])['fresh'], lag_seconds: asRecord(x['freshness'])['lagSeconds'] };
    }),
    dead_letter_queue: {
      open: dlq['open'],
      oldest_at: dlq['oldestAt'] ?? null,
      by_entity: labelValues(dlq['byEntity']),
      items: asArray(dlq['items']).slice(0, 10).map((i) => pick(i, ['entity', 'reasonCode', 'since', 'attempts'])),
    },
    inbox: pick(r['inbox'], ['known', 'pending', 'oldestPendingAt']),
    reconciliation: pick(r['reconciliation'], ['lastDailyAt', 'lastWeeklyAt', 'lastDivergences', 'absentCandidates']),
    webhook: { state: webhook['state'], managed_state: webhook['managedState'], last_received_at: webhook['lastReceivedAt'] ?? null, last_checked_at: webhook['lastCheckedAt'] ?? null, missing_event_types: asArray(webhook['missingEventTypes']).length, failure: typeof webhook['failure'] === 'string' ? clip(webhook['failure'].replace(/https?:\/\/\S+/g, '[url]').replace(/[A-Za-z0-9_-]{24,}/g, '[id]'), 160) : null },
    alerts: asArray(r['alerts']).slice(0, 20).map((a) => pick(a, ['code', 'severity', 'since'])),
  };
}

/** `TixrPanelDtos.Status` -> health summary (the SUPERADMIN-only `technical` block is dropped). */
export function projectTixrStatus(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  return {
    ...pick(r, ['state', 'captureComplete', 'projectionComplete', 'fresh', 'firstCompletedAt', 'lastRunAt', 'dlqPending', 'dataUntil', 'checkinsFromSnapshot']),
    alerts: asArray(r['alerts']).slice(0, 20).map((a) => pick(a, ['code', 'severity', 'since', 'groupName'])),
  };
}

/** A Shopify store: state and counts, never the domain or any credential. */
export function projectShopifyStore(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  return {
    ...pick(r, ['installationRef', 'shopName', 'currency', 'state', 'overall', 'attention', 'ordersLimitedTo60Days', 'ordersHistoryFrom', 'ordersSince', 'lastSyncAt', 'failingSince', 'dlqPending', 'connectedAt', 'disconnectedAt']),
    missing_scopes: asArray(r['missingScopes']).slice(0, 20),
    counts: pick(r['counts'], ['orders', 'customers', 'products']),
    dead_letters_by_entity: labelValues(r['dlqByEntity']),
    history: pick(r['history'], ['step', 'done', 'total']),
  };
}

/**
 * Register the integration status tool.
 *
 * @param server       - The `McpServer` instance to register the tool on.
 * @param dataClient   - The session's `DataClient` (token source and tenant).
 * @param neventApiUrl - Base URL of nev-api.
 */
export function registerIntegrationStatusTool(server: McpServer, dataClient: DataClient, neventApiUrl: string): void {
  const api = new ReadApi(dataClient, neventApiUrl);

  server.tool(
    'nevent_integration_status',
    'Check the health of the organization\'s ticketing and e-commerce integrations. view "overview" (default): which integrations are validated and active (optional type filter). view "vivenu" / "tixr": how healthy the connection is: whether the data is up to date per entity, how many records are stuck in the dead-letter queue and why, the webhook state, when the key expires and the open alerts (the usual answer to "why are my sales missing"). view "shopify": each connected store with its state, what needs attention, missing permissions and the counts of orders, customers and products synced. view "running_syncs": syncs running right now. view "scheduled_syncs": how often each provider syncs automatically. Read-only: it reads Nevent\'s own state, never calls the provider, never starts or cancels a sync, and never returns credentials, keys or webhook URLs; connecting, repairing or syncing is done in the Nevent admin panel. A 404 on vivenu / tixr / shopify means the organization has no such integration. Needs the Admin or Owner role. Scoped to the active tenant by the session JWT. Also known as: integraciones, Vivenu, Tixr, Shopify, sincronización, estado de la conexión, ventas que no llegan (Ajustes > Integraciones).',
    IntegrationStatusSchema,
    { title: 'Integration status', ...READ_ONLY_ANNOTATIONS },
    async (params) => {
      const denied = checkMode('nevent_integration_status');
      if (denied) return err(denied);

      const view: IntegrationView = params.view ?? 'overview';
      const misplaced = rejectInapplicableParams(params, view, { overview: ['type'] }, ['type']);
      if (misplaced) return err(misplaced);

      try {
        switch (view) {
          case 'overview':
            return ok({ view, integrations: asArray(await api.nevApi('/tenants/integrations/validated', { type: params.type })).slice(0, LIST_MAX).map((i) => pick(i, ['providerId', 'providerName'])) });
          case 'vivenu':
            return ok({ view, ...projectVivenuStatus(await api.nevApi('/integrations/vivenu/installation/status')) });
          case 'tixr':
            return ok({ view, ...projectTixrStatus(await api.nevApi('/integrations/tixr/installation/status')) });
          case 'shopify':
            return ok({ view, stores: asArray(await api.nevApi('/integrations/shopify/installation')).slice(0, LIST_MAX).map(projectShopifyStore) });
          case 'running_syncs': {
            const { tenantId } = confirmationIdentity(dataClient);
            const rows = asArray(await api.nevApi('/sync/executions/running/all')).map((r) => asRecord(r)).filter((r) => tenantId !== '' && r['tenantId'] === tenantId);
            return ok({
              view,
              running: rows.slice(0, LIST_MAX).map((r) => ({ provider: r['providerId'], status: r['status'], started_at: r['startedAt'], heartbeat_at: r['heartbeatAt'] ?? null, cancel_requested: r['cancelRequested'] === true })),
              total: rows.length,
              note: 'Read from the database: a record can be stale if the instance that ran it crashed (check heartbeat_at).',
            });
          }
          case 'scheduled_syncs': {
            const { tenantId } = confirmationIdentity(dataClient);
            if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) return err(invalidRequest('The organization of this session could not be determined: sign in again.', 'no_active_tenant'));
            return ok({ view, schedules: asArray(await api.nevApi(`/sync/tenant/${encodeURIComponent(tenantId)}`)).slice(0, LIST_MAX).map((s) => pick(s, ['providerId', 'enabled', 'intervalMinutes'])) });
          }
        }
      } catch (caught) {
        if (caught instanceof NeventApiError && caught.neventError.code === 'not_found' && (params.view === 'vivenu' || params.view === 'tixr' || params.view === 'shopify')) {
          return ok({ view: params.view, connected: false, message: `The organization has no ${params.view} integration (or this one is not set up).` });
        }
        return err(explainError(caught));
      }
    }
  );
}
