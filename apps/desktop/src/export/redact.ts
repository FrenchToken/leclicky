// Text redaction for trajectory logs and exports (SPEC §I, D14).
// Redacts: emails, sk-... keys, Bearer ... tokens, and 13–19 digit numbers (contiguous or card-formatted).

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const CONTIGUOUS_DIGITS_RE = /(?<!\d)\d{13,19}(?!\d)/g;
const GROUPED_CARD_RE = /(?<!\d)(?:\d{4}[ -]){2,3}\d{1,7}(?!\d)/g;

export function redactText(input: string): string {
  let out = input
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(SK_KEY_RE, '[REDACTED_KEY]')
    .replace(BEARER_RE, 'Bearer [REDACTED_TOKEN]')
    .replace(CONTIGUOUS_DIGITS_RE, '[REDACTED_NUMBER]');

  // Redact space/dash-grouped sequences whose digit count is 13..19 (e.g. payment cards).
  out = out.replace(GROUPED_CARD_RE, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 ? '[REDACTED_NUMBER]' : match;
  });

  return out;
}

/**
 * Recursively redacts string values inside a JSON-compatible value while leaving numbers,
 * booleans, null, and object keys untouched (so numeric timestamps like tsMs are never mangled).
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value && typeof value === 'object') {
    if (Buffer.isBuffer(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Never corrupt cryptographic hashes or binary fields.
      if (k === 'imageSha256' || k === 'sha256') {
        out[k] = v;
      } else {
        out[k] = redactDeep(v);
      }
    }
    return out as T;
  }
  return value;
}
