/**
 * Optional `response_format` parameter shared by the tools that can return
 * very large records (a template's full HTML/MJML, a campaign's full body).
 *
 * `"detailed"` is the default so existing clients see exactly what they saw
 * before; `"concise"` returns the same record without the bulky fields and
 * says how to fetch them.
 *
 * @module schemas/response-format
 */

import { z } from 'zod';

/** Allowed values of `response_format`. */
export const RESPONSE_FORMATS = ['concise', 'detailed'] as const;

/** `response_format` input field, spread into a tool's raw input shape. */
export const ResponseFormatSchema = z
  .enum(RESPONSE_FORMATS)
  .optional()
  .describe(
    'Optional. "detailed" (default) returns the full record, including large bodies. ' +
    '"concise" omits the large bodies (HTML/MJML/email body) and returns only metadata and sizes: ' +
    'use it to inspect or choose among records cheaply, then request "detailed" for the one you need.'
  );

/** Resolved value type. */
export type ResponseFormat = (typeof RESPONSE_FORMATS)[number];
