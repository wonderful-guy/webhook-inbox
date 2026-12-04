import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import pg from 'pg';
import type { PlaidJwk } from '../src/index.js';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://localhost:5432/postgres';

export function stripeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt_1',
    object: 'event',
    type: 'payment_intent.succeeded',
    created: 1_760_000_000,
    livemode: false,
    data: { object: { id: 'pi_1', object: 'payment_intent', amount: 1250 } },
    ...overrides,
  };
}

export function plaidKeys(kid = 'key-1'): { privateKey: KeyObject; jwk: PlaidJwk } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig', expired_at: null } as PlaidJwk;
  return { privateKey, jwk };
}

export function plaidJwt(
  body: string,
  privateKey: KeyObject,
  opts: { kid?: string; iat?: number; alg?: string; bodyHash?: string } = {},
): string {
  const header = { alg: opts.alg ?? 'ES256', kid: opts.kid ?? 'key-1', typ: 'JWT' };
  const claims = {
    iat: opts.iat ?? Math.floor(Date.now() / 1000),
    request_body_sha256: opts.bodyHash ?? createHash('sha256').update(body).digest('hex'),
  };
  const seg = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = `${seg(header)}.${seg(claims)}`;
  const sig = sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${sig.toString('base64url')}`;
}

export async function withSchema<T>(fn: (pool: pg.Pool, schema: string) => Promise<T>): Promise<T> {
  const schema = `wi_test_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10, options: `-c search_path=${schema}` });
  try {
    return await fn(pool, schema);
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
}
