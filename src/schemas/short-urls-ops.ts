/**
 * Zod validation schemas of the short URL tools added in coverage phase 5.
 *
 *  1. nevent_short_url_health   — READ:   POST /admin/short-url/validate?shortCode= (reads only), GET /{code}/reconcile/stats
 *  2. nevent_reconcile_short_url — WRITE:  POST /admin/short-url/{code}/reconcile
 *  3. nevent_delete_short_url   — DELETE: DELETE /admin/short-url/{id} (a soft delete: the link is deactivated)
 *
 * @module schemas/short-urls-ops
 */

import { z } from 'zod';

const shortCode = z
  .string()
  .regex(/^[A-Za-z0-9]{6,8}$/, 'Short code must be 6-8 alphanumeric characters')
  .describe('Short code (6-8 alphanumeric characters), e.g. "Xj4K9a".');

/** Input schema for `nevent_short_url_health`. */
export const ShortUrlHealthSchema = {
  view: z
    .enum(['code_available', 'reconcile_stats'])
    .describe('code_available: whether a short code is free before creating a link with it (needs short_code; codes are unique across ALL organizations, and a deleted link keeps its code). reconcile_stats: for a campaign link (needs short_code of the PARENT link) how many of its per-user links have a stored click count that differs from the real one.'),
  short_code: shortCode,
};

/** Input schema for `nevent_reconcile_short_url`. */
export const ReconcileShortUrlSchema = {
  parent_short_code: shortCode.describe('Short code of the PARENT link of a campaign (from nevent_list_short_urls, isParent=true).'),
};

/** Input schema for `nevent_delete_short_url`. */
export const DeleteShortUrlSchema = {
  id: z.string().regex(/^[a-f0-9]{24}$/i, 'Must be a 24-character MongoDB ObjectId (hex string)').describe('The short URL id (24 hex characters), field "id" of nevent_list_short_urls.'),
  confirmed: z.boolean().optional().describe('Must be true to delete, and only after the user explicitly agreed to take THIS link offline. Without it nothing changes and the tool answers with the link and what would happen.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview, unchanged. Required together with confirmed=true; valid 10 minutes; refused if the link changed.'),
};
