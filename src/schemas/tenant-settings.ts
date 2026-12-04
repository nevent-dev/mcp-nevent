/**
 * Zod validation schemas of the organization settings tools (coverage phase 5).
 *
 *  1. nevent_update_regional_settings — WRITE: nev-api PUT /tenants/{id}/regional-context
 *  2. nevent_event_complement         — WRITE: nev-api PUT /events/{id}/complement
 *
 * The tenant of the regional settings is never a parameter: it is the one of the session.
 *
 * @module schemas/tenant-settings
 */

import { z } from 'zod';
import { objectId } from '../tools/phase5-support.js';

/** Input schema for `nevent_update_regional_settings`. */
export const UpdateRegionalSettingsSchema = {
  operating_country: z.string().regex(/^[A-Z]{2}$/, 'Must be an ISO 3166-1 alpha-2 code such as ES').optional().describe('Country the organization operates in (ISO 3166-1 alpha-2, e.g. ES). It must be an open market of Nevent.'),
  time_zone: z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/, 'Must be an IANA time zone such as Europe/Madrid').optional().describe('IANA time zone (e.g. Europe/Madrid). It must belong to the operating country. It decides the day boundaries of reports and the sending window.'),
  reporting_currency: z.string().regex(/^[A-Z]{3}$/, 'Must be an ISO 4217 code such as EUR').optional().describe('Currency reports are valued in (ISO 4217, e.g. EUR). It does not change ticket prices or the checkout currency.'),
  communication_language: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, 'Must be a BCP 47 tag such as es or es-ES').optional().describe('Default language of messages to contacts without their own (BCP 47, e.g. es). Locked unless the organization has the feature.'),
  confirmed: z.boolean().optional().describe('Must be true to change the settings, and only after the user explicitly agreed to THESE new values (read them the before and after and what depends on them). Without it nothing changes.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview, unchanged. Required together with confirmed=true; valid 10 minutes; refused if the settings changed since the preview.'),
};

/** Input schema for `nevent_event_complement`. */
export const EventComplementSchema = {
  event_id: objectId('event').describe('Event ID (from nevent_list_events).'),
  complement: z.boolean().describe('true: mark the event as a complement (accommodation, transport, camping, parking... something sold on top of a ticket). false: it is not a complement (dismisses the suggestion and restores the previous nature).'),
  confirmed: z.boolean().optional().describe('Must be true to apply it, and only after the user explicitly agreed. Without it nothing changes and the tool answers with the event and what would happen.'),
  confirmation_token: z.string().trim().max(200).optional().describe('The confirmation_token of the preview, unchanged. Required together with confirmed=true; valid 10 minutes.'),
};
