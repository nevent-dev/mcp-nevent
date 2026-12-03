/**
 * Zod validation schemas for the landing-registration tools (coverage phase 3).
 *
 *  1. nevent_list_registrations   — READ:  nev-api GET /admin/landing-registrations (personal data: hidden from the support bot and read-only clients)
 *  2. nevent_review_registrations — WRITE: nev-api POST /admin/landing-registrations/{id}/approve | /reject
 *
 * A landing registration is a purchase made from a landing page of an event that needs the
 * organizer's approval (`PENDING_APPROVAL`). The tenant is never a parameter: nev-api resolves it from the JWT.
 *
 * @module schemas/registrations
 */

import { z } from 'zod';

const eventId = z
  .string()
  .regex(/^[0-9a-f]{24}$/, 'Must be a 24-character lowercase hex event ID')
  .describe('Event ID (24-char hex). Get it from nevent_list_events.');

/** Purchase ids are Mongo ObjectIds. */
const purchaseId = z.string().regex(/^[0-9a-f]{24}$/, 'Must be a 24-character lowercase hex registration (purchase) ID');

/** States a registration can be listed in (default PENDING_APPROVAL, the ones waiting for a decision). */
export const REGISTRATION_STATES = ['PENDING_APPROVAL', 'SUCCEEDED', 'FAILED'] as const;
export type RegistrationState = (typeof REGISTRATION_STATES)[number];

export const REGISTRATIONS_LIST_MAX = 50;

/**
 * Input schema for `nevent_list_registrations`.
 */
export const ListRegistrationsSchema = {
  event_id: eventId.optional().describe('Only the registrations of this event. Without it, all the events of the organization.'),
  state: z
    .enum(REGISTRATION_STATES)
    .optional()
    .describe('PENDING_APPROVAL (default): waiting for a decision. SUCCEEDED: approved (tickets issued). FAILED: rejected.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(REGISTRATIONS_LIST_MAX)
    .optional()
    .describe(`How many registrations to return, newest first (default 25, max ${REGISTRATIONS_LIST_MAX}). The answer also says how many exist.`),
};

export const REGISTRATION_ACTIONS = ['approve', 'reject'] as const;
export type RegistrationAction = (typeof REGISTRATION_ACTIONS)[number];

/** Registrations decided in one call. */
export const REVIEW_REGISTRATIONS_MAX = 25;

/**
 * Input schema for `nevent_review_registrations`.
 */
export const ReviewRegistrationsSchema = {
  action: z
    .enum(REGISTRATION_ACTIONS)
    .describe(
      'approve: accept the registrations; each one gets its ticket(s), free of charge, available at once. ' +
      'reject: refuse them; the registration is closed as FAILED and no ticket is issued. Neither can be undone from here.'
    ),
  purchase_ids: z
    .array(purchaseId)
    .min(1)
    .max(REVIEW_REGISTRATIONS_MAX)
    .describe(`The registrations to decide, by purchase_id from nevent_list_registrations (1-${REVIEW_REGISTRATIONS_MAX}). Each one is decided on its own and gets its own result.`),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      'Must be true to reject, and to decide more than one registration in one call, and only after the user explicitly agreed to THAT decision for THOSE registrations. ' +
      'A single approval does not need it. Without it nothing changes and the tool answers with what would happen.'
    ),
};
