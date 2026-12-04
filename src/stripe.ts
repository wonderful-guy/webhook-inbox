import { createHmac, timingSafeEqual } from 'node:crypto';
import { SignatureError } from './errors.js';

export interface StripeVerifyOptions {
  /** Max age of the signed timestamp in seconds. Stripe's own libraries use 300. */
  toleranceSec?: number;
  /** Clock override for tests, in milliseconds. */
  now?: () => number;
}

/** The fields every Stripe event has. Your handlers can narrow `data.object` further. */
export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  api_version?: string | null;
  account?: string;
  data: { object: Record<string, unknown> & { id?: string }; previous_attributes?: Record<string, unknown> };
  [key: string]: unknown;
}

interface ParsedHeader {
  timestamp: number;
  signatures: string[];
}

function parseHeader(header: string): ParsedHeader {
  let timestamp = Number.NaN;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') timestamp = Number(value);
    else if (key === 'v1') signatures.push(value);
  }
  if (!Number.isInteger(timestamp)) {
    throw new SignatureError('malformed_header', 'Stripe-Signature has no valid t= timestamp');
  }
  if (signatures.length === 0) {
    throw new SignatureError('malformed_header', 'Stripe-Signature has no v1= signature');
  }
  return { timestamp, signatures };
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** Computes the Stripe-Signature header for a payload. Useful in your own tests. */
export function signStripePayload(payload: string | Buffer, secret: string, timestampSec: number): string {
  const sig = createHmac('sha256', secret).update(`${timestampSec}.`).update(payload).digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

/**
 * Verifies a Stripe webhook and returns the parsed event.
 *
 * `rawBody` must be the exact bytes Stripe sent. A body that was parsed and
 * re-serialized will not match. `secret` can be a list so you can rotate
 * endpoint secrets without downtime.
 */
export function verifyStripeWebhook(
  rawBody: string | Buffer,
  header: string | string[] | undefined,
  secret: string | readonly string[],
  options: StripeVerifyOptions = {},
): StripeEvent {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) throw new SignatureError('missing_header', 'Missing Stripe-Signature header');

  const { timestamp, signatures } = parseHeader(value);
  const tolerance = options.toleranceSec ?? 300;
  const nowSec = Math.floor((options.now ?? Date.now)() / 1000);
  if (tolerance > 0 && Math.abs(nowSec - timestamp) > tolerance) {
    throw new SignatureError('timestamp_out_of_range', 'Stripe-Signature timestamp is outside the tolerance window');
  }

  const secrets = typeof secret === 'string' ? [secret] : secret;
  const matched = secrets.some((s) => {
    const expected = signStripePayload(rawBody, s, timestamp).split('v1=')[1] ?? '';
    return signatures.some((candidate) => safeEqualHex(candidate, expected));
  });
  if (!matched) throw new SignatureError('no_matching_signature', 'No Stripe signature matches the payload');

  let event: unknown;
  try {
    event = JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'));
  } catch {
    throw new SignatureError('invalid_payload', 'Signed payload is not valid JSON');
  }
  if (!event || typeof event !== 'object' || typeof (event as StripeEvent).id !== 'string' || typeof (event as StripeEvent).type !== 'string') {
    throw new SignatureError('invalid_payload', 'Signed payload is not a Stripe event');
  }
  return event as StripeEvent;
}
