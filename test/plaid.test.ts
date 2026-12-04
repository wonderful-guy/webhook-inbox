import { describe, expect, it, vi } from 'vitest';
import { SignatureError, plaidKeyResolver, verifyPlaidWebhook } from '../src/index.js';
import { plaidJwt, plaidKeys } from './helpers.js';

const body = JSON.stringify({ webhook_type: 'TRANSFER', webhook_code: 'TRANSFER_EVENTS_UPDATE', environment: 'sandbox' });
const { privateKey, jwk } = plaidKeys();
const getKey = async (kid: string) => (kid === 'key-1' ? jwk : null);

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SignatureError) return e.code;
    throw e;
  }
  return undefined;
}

describe('verifyPlaidWebhook', () => {
  it('verifies a valid JWT and returns the body and its hash', async () => {
    const out = await verifyPlaidWebhook(body, plaidJwt(body, privateKey), { getKey });
    expect(out.body.webhook_code).toBe('TRANSFER_EVENTS_UPDATE');
    expect(out.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a body that does not match request_body_sha256', async () => {
    const jwt = plaidJwt(body, privateKey);
    const tampered = body.replace('sandbox', 'production');
    expect(await code(verifyPlaidWebhook(tampered, jwt, { getKey }))).toBe('body_hash_mismatch');
  });

  it('rejects a JWT signed by another key', async () => {
    const other = plaidKeys();
    expect(await code(verifyPlaidWebhook(body, plaidJwt(body, other.privateKey), { getKey }))).toBe('no_matching_signature');
  });

  it('rejects alg other than ES256, including "none"', async () => {
    expect(await code(verifyPlaidWebhook(body, plaidJwt(body, privateKey, { alg: 'none' }), { getKey }))).toBe('unsupported_algorithm');
    expect(await code(verifyPlaidWebhook(body, plaidJwt(body, privateKey, { alg: 'HS256' }), { getKey }))).toBe('unsupported_algorithm');
  });

  it('rejects unknown and expired keys', async () => {
    expect(await code(verifyPlaidWebhook(body, plaidJwt(body, privateKey, { kid: 'nope' }), { getKey }))).toBe('unknown_key');
    const expired = { ...jwk, expired_at: Math.floor(Date.now() / 1000) - 10 };
    expect(await code(verifyPlaidWebhook(body, plaidJwt(body, privateKey), { getKey: async () => expired }))).toBe('unknown_key');
  });

  it('rejects an old iat', async () => {
    const jwt = plaidJwt(body, privateKey, { iat: Math.floor(Date.now() / 1000) - 301 });
    expect(await code(verifyPlaidWebhook(body, jwt, { getKey }))).toBe('timestamp_out_of_range');
  });

  it('rejects missing and malformed headers', async () => {
    expect(await code(verifyPlaidWebhook(body, undefined, { getKey }))).toBe('missing_header');
    expect(await code(verifyPlaidWebhook(body, 'a.b', { getKey }))).toBe('malformed_header');
    expect(await code(verifyPlaidWebhook(body, '!!.!!.!!', { getKey }))).toBe('malformed_header');
  });
});

describe('plaidKeyResolver', () => {
  it('fetches a key once and serves it from cache', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ key: jwk }), { status: 200 }));
    const resolve = plaidKeyResolver({ clientId: 'c', secret: 's', env: 'sandbox', fetch: fetchMock as unknown as typeof fetch });
    expect(await resolve('key-1')).toEqual(jwk);
    expect(await resolve('key-1')).toEqual(jwk);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://sandbox.plaid.com/webhook_verification_key/get');
    expect(JSON.parse(String(init.body))).toEqual({ client_id: 'c', secret: 's', key_id: 'key-1' });
  });

  it('throws on API errors instead of silently rejecting webhooks', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 400 }));
    const resolve = plaidKeyResolver({ clientId: 'c', secret: 'bad', env: 'production', fetch: fetchMock as unknown as typeof fetch });
    await expect(resolve('key-1')).rejects.toThrow(/status 400/);
  });
});
