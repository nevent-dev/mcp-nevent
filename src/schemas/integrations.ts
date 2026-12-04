/**
 * Zod validation schema of `nevent_integration_status` (coverage phase 5, READ).
 *
 * @module schemas/integrations
 */

import { z } from 'zod';

export const INTEGRATION_VIEWS = ['overview', 'vivenu', 'tixr', 'shopify', 'running_syncs', 'scheduled_syncs'] as const;
export type IntegrationView = (typeof INTEGRATION_VIEWS)[number];

/** Input schema for `nevent_integration_status`. */
export const IntegrationStatusSchema = {
  view: z
    .enum(INTEGRATION_VIEWS)
    .optional()
    .describe(
      'overview (default): the integrations that are validated and working (provider ids and names). ' +
      'vivenu: health of the Vivenu connection (sync freshness, dead-letter queue, webhook, alerts). ' +
      'tixr: health of the Tixr connection. ' +
      'shopify: the connected Shopify stores with their sync state and counts. ' +
      'running_syncs: syncs running right now. ' +
      'scheduled_syncs: the automatic sync schedule per provider.'
    ),
  type: z
    .string()
    .regex(/^[a-z_-]{2,30}$/, 'Must be a provider type such as ticketing')
    .optional()
    .describe('overview only: filter by provider type (e.g. ticketing, ecommerce, marketing).'),
};
