/**
 * Masking of personal data inside free text (e-mail addresses and phone numbers).
 *
 * Shared by the tool-call log (`tools/logging.ts`), the action tools and the HTTP client's
 * upstream-error log, so every place that stores or returns text that may quote a person's
 * data masks it the same way.
 *
 * @module pii-mask
 */

const EMAIL_PATTERN = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** A run of digits that may be separated by spaces, dots, dashes or parentheses; checked by `maskPhones`. */
const PHONE_CANDIDATE = /(?<![\w-])\+?\d[\d ().-]{5,}\d(?![\w-])/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Replace phone-like numbers (8 to 15 digits, not a plain date) by `[phone]`. */
function maskPhones(text: string): string {
  return text.replace(PHONE_CANDIDATE, (match) => {
    const digits = match.replace(/\D/g, '').length;
    if (digits < 8 || digits > 15 || ISO_DATE.test(match)) return match;
    return '[phone]';
  });
}

/** Replace e-mail addresses and phone numbers inside a string by `[email]` / `[phone]`. */
export function maskPiiInString(text: string): string {
  return maskPhones(text.replace(EMAIL_PATTERN, '[email]'));
}
