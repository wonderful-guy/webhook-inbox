import { describe, expect, it } from 'vitest';
import { SignatureError, signStripePayload, verifyStripeWebhook } from '../src/index.js';
import { stripeEvent } from './helpers.js';

const secret = 'whsec_test_secret';
const now = 1_760_000_100;
const clock = () => now * 1000;
const body = JSON.stringify(stripeEvent());

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof SignatureError) return e.code;
    throw e;
  }
  return undefined;
}

describe('verifyStripeWebhook', () => {
  it('returns the parsed event for a valid signature', () => {
    const header = signStripePayload(body, secret, now);
    const event = verifyStripeWebhook(body, header, secret, { now: clock });
    expect(event.id).toBe('evt_1');
    expect(event.type).toBe('payment_intent.succeeded');
  });

  it('accepts a Buffer body', () => {
    const header = signStripePayload(body, secret, now);
    expect(verifyStripeWebhook(Buffer.from(body), header, secret, { now: clock }).id).toBe('evt_1');
  });

  it('rejects a body that was re-serialized', () => {
    const header = signStripePayload(body, secret, now);
    const reserialized = JSON.stringify(JSON.parse(body), null, 2);
    expect(code(() => verifyStripeWebhook(reserialized, header, secret, { now: clock }))).toBe('no_matching_signature');
  });

  it('rejects the wrong secret', () => {
    const header = signStripePayload(body, 'whsec_other', now);
    expect(code(() => verifyStripeWebhook(body, header, secret, { now: clock }))).toBe('no_matching_signature');
  });

  it('supports secret rotation with a list of secrets', () => {
    const header = signStripePayload(body, 'whsec_new', now);
    expect(verifyStripeWebhook(body, header, ['whsec_old', 'whsec_new'], { now: clock }).id).toBe('evt_1');
  });

  it('accepts a header with several v1 signatures', () => {
    const good = signStripePayload(body, secret, now).split('v1=')[1];
    const header = `t=${now},v1=${'0'.repeat(64)},v1=${good},v0=abc`;
    expect(verifyStripeWebhook(body, header, secret, { now: clock }).id).toBe('evt_1');
  });

  it('rejects timestamps outside the tolerance (replay protection)', () => {
    const header = signStripePayload(body, secret, now - 301);
    expect(code(() => verifyStripeWebhook(body, header, secret, { now: clock }))).toBe('timestamp_out_of_range');
  });

  it('allows a custom tolerance', () => {
    const header = signStripePayload(body, secret, now - 500);
    expect(verifyStripeWebhook(body, header, secret, { now: clock, toleranceSec: 600 }).id).toBe('evt_1');
  });

  it('rejects missing and malformed headers', () => {
    expect(code(() => verifyStripeWebhook(body, undefined, secret))).toBe('missing_header');
    expect(code(() => verifyStripeWebhook(body, 'garbage', secret))).toBe('malformed_header');
    expect(code(() => verifyStripeWebhook(body, `t=${now}`, secret, { now: clock }))).toBe('malformed_header');
    expect(code(() => verifyStripeWebhook(body, 'v1=abc', secret, { now: clock }))).toBe('malformed_header');
  });

  it('does not throw on non-hex or short signatures', () => {
    const header = `t=${now},v1=zz`;
    expect(code(() => verifyStripeWebhook(body, header, secret, { now: clock }))).toBe('no_matching_signature');
  });

  it('rejects a signed payload that is not an event', () => {
    const notEvent = JSON.stringify({ hello: 'world' });
    const header = signStripePayload(notEvent, secret, now);
    expect(code(() => verifyStripeWebhook(notEvent, header, secret, { now: clock }))).toBe('invalid_payload');
  });
});
