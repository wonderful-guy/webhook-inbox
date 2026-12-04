import { createHash, createPublicKey, timingSafeEqual, verify, type JsonWebKeyInput } from 'node:crypto';
import { SignatureError } from './errors.js';

/** A Plaid webhook verification key as returned by /webhook_verification_key/get. */
export interface PlaidJwk {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  use?: string;
  kid?: string;
  alg?: string;
  /** Unix seconds. Plaid sets this when a key is rotated out. */
  expired_at?: number | null;
  created_at?: number;
}

export type PlaidKeyResolver = (kid: string) => Promise<PlaidJwk | null | undefined>;

export interface PlaidVerifyOptions {
  /** Resolves the public key for the JWT's `kid`. See `plaidKeyResolver`. */
  getKey: PlaidKeyResolver;
  /** Max age of the JWT `iat` claim in seconds. Plaid recommends 5 minutes. */
  maxAgeSec?: number;
  now?: () => number;
}

export interface PlaidWebhook {
  webhook_type: string;
  webhook_code: string;
  item_id?: string;
  environment?: string;
  [key: string]: unknown;
}

export interface VerifiedPlaidWebhook {
  body: PlaidWebhook;
  /** SHA-256 of the raw body, hex. Plaid sends no event id, so this is the dedupe key. */
  bodySha256: string;
}

function b64urlJson(segment: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new SignatureError('malformed_header', 'Plaid-Verification is not a valid JWT');
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Verifies a Plaid webhook using the JWT in the `Plaid-Verification` header:
 * ES256 signature, `iat` freshness, and the `request_body_sha256` claim
 * against the raw body.
 */
export async function verifyPlaidWebhook(
  rawBody: string | Buffer,
  header: string | string[] | undefined,
  options: PlaidVerifyOptions,
): Promise<VerifiedPlaidWebhook> {
  const token = Array.isArray(header) ? header[0] : header;
  if (!token) throw new SignatureError('missing_header', 'Missing Plaid-Verification header');

  const parts = token.split('.');
  if (parts.length !== 3) throw new SignatureError('malformed_header', 'Plaid-Verification is not a valid JWT');
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];

  const jwtHeader = b64urlJson(headerSeg);
  if (jwtHeader.alg !== 'ES256') {
    throw new SignatureError('unsupported_algorithm', `Expected ES256, got ${String(jwtHeader.alg)}`);
  }
  if (typeof jwtHeader.kid !== 'string' || jwtHeader.kid.length === 0) {
    throw new SignatureError('malformed_header', 'JWT header has no kid');
  }

  const jwk = await options.getKey(jwtHeader.kid);
  if (!jwk) throw new SignatureError('unknown_key', `No Plaid key for kid ${jwtHeader.kid}`);
  const nowSec = Math.floor((options.now ?? Date.now)() / 1000);
  if (jwk.expired_at != null && jwk.expired_at <= nowSec) {
    throw new SignatureError('unknown_key', `Plaid key ${jwtHeader.kid} has expired`);
  }

  let valid = false;
  try {
    const { kid: _kid, alg: _alg, expired_at: _exp, created_at: _created, ...keyMaterial } = jwk;
    const key = createPublicKey({ key: keyMaterial as JsonWebKeyInput['key'], format: 'jwk' });
    valid = verify(
      'sha256',
      Buffer.from(`${headerSeg}.${payloadSeg}`),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(sigSeg, 'base64url'),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new SignatureError('no_matching_signature', 'Plaid JWT signature is invalid');

  const claims = b64urlJson(payloadSeg);
  const iat = claims.iat;
  const maxAge = options.maxAgeSec ?? 300;
  if (typeof iat !== 'number' || nowSec - iat > maxAge || iat - nowSec > 60) {
    throw new SignatureError('timestamp_out_of_range', 'Plaid JWT iat is outside the allowed window');
  }

  const bodySha256 = sha256Hex(rawBody);
  const claimed = claims.request_body_sha256;
  if (
    typeof claimed !== 'string' ||
    claimed.length !== bodySha256.length ||
    !timingSafeEqual(Buffer.from(claimed), Buffer.from(bodySha256))
  ) {
    throw new SignatureError('body_hash_mismatch', 'Body does not match request_body_sha256');
  }

  let body: unknown;
  try {
    body = JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'));
  } catch {
    throw new SignatureError('invalid_payload', 'Signed payload is not valid JSON');
  }
  const typed = body as PlaidWebhook;
  if (!typed || typeof typed.webhook_type !== 'string' || typeof typed.webhook_code !== 'string') {
    throw new SignatureError('invalid_payload', 'Signed payload is not a Plaid webhook');
  }
  return { body: typed, bodySha256 };
}

export interface PlaidKeyResolverOptions {
  clientId: string;
  secret: string;
  env: 'sandbox' | 'production';
  /** How long to cache a key, in ms. Default 24 hours. Expired keys are refetched. */
  cacheMs?: number;
  fetch?: typeof fetch;
}

/** Fetches and caches keys from Plaid's /webhook_verification_key/get endpoint. */
export function plaidKeyResolver(options: PlaidKeyResolverOptions): PlaidKeyResolver {
  const cache = new Map<string, { key: PlaidJwk; at: number }>();
  const cacheMs = options.cacheMs ?? 24 * 60 * 60 * 1000;
  const doFetch = options.fetch ?? fetch;

  return async (kid) => {
    const hit = cache.get(kid);
    if (hit && Date.now() - hit.at < cacheMs && hit.key.expired_at == null) return hit.key;

    const res = await doFetch(`https://${options.env}.plaid.com/webhook_verification_key/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: options.clientId, secret: options.secret, key_id: kid }),
    });
    // Any failure here throws instead of returning null: a bad client secret
    // should surface as a 500 (and a Plaid retry), not as silently rejected webhooks.
    if (!res.ok) throw new Error(`Plaid key fetch failed with status ${res.status}`);
    const json = (await res.json()) as { key?: PlaidJwk };
    if (!json.key) return null;
    cache.set(kid, { key: json.key, at: Date.now() });
    return json.key;
  };
}
