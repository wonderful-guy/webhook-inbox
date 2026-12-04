import { describe, expect, it } from 'vitest';
import { MemoryStore, PostgresStore, type InboxStore } from '../src/index.js';
import { withSchema } from './helpers.js';

type Ctx = { store: InboxStore; expireLocks: () => Promise<void> };

function contract(name: string, run: (fn: (ctx: Ctx) => Promise<void>) => Promise<void>) {
  describe(`${name} store contract`, () => {
    const begin = (store: InboxStore, id = 'evt_1', lockMs = 60_000) =>
      store.begin({ provider: 'stripe', eventId: id, eventType: 't', payload: { id }, lockMs });

    it('acquires a new event on attempt 1', () =>
      run(async ({ store }) => {
        expect(await begin(store)).toEqual({ outcome: 'acquired', attempt: 1 });
      }));

    it('reports locked while another worker holds a live lock', () =>
      run(async ({ store }) => {
        await begin(store);
        expect(await begin(store)).toEqual({ outcome: 'locked' });
      }));

    it('reports duplicate after completion', () =>
      run(async ({ store }) => {
        await begin(store);
        await store.complete('stripe', 'evt_1');
        expect(await begin(store)).toEqual({ outcome: 'duplicate' });
      }));

    it('re-acquires a failed event with the next attempt number', () =>
      run(async ({ store }) => {
        await begin(store);
        await store.fail('stripe', 'evt_1', 'boom', false);
        expect(await begin(store)).toEqual({ outcome: 'acquired', attempt: 2 });
        await store.fail('stripe', 'evt_1', 'boom', false);
        expect(await begin(store)).toEqual({ outcome: 'acquired', attempt: 3 });
      }));

    it('treats dead events as duplicates', () =>
      run(async ({ store }) => {
        await begin(store);
        await store.fail('stripe', 'evt_1', 'boom', true);
        expect(await begin(store)).toEqual({ outcome: 'duplicate' });
      }));

    it('takes over an expired lock from a crashed worker', () =>
      run(async ({ store, expireLocks }) => {
        await begin(store);
        await expireLocks();
        expect(await begin(store)).toEqual({ outcome: 'acquired', attempt: 2 });
      }));

    it('keeps providers apart', () =>
      run(async ({ store }) => {
        await begin(store);
        const plaid = await store.begin({ provider: 'plaid', eventId: 'evt_1', eventType: 't', lockMs: 1000 });
        expect(plaid.outcome).toBe('acquired');
      }));

    it('tracks ordering per key and flags older events as stale', () =>
      run(async ({ store }) => {
        const t = (s: number) => new Date(1_760_000_000_000 + s * 1000);
        expect(await store.checkOrdering('acct:pi_1', t(10))).toEqual({ stale: false });
        expect(await store.checkOrdering('acct:pi_1', t(20))).toEqual({ stale: false });
        expect(await store.checkOrdering('acct:pi_1', t(15))).toEqual({ stale: true });
        expect(await store.checkOrdering('acct:pi_1', t(20))).toEqual({ stale: false });
        expect(await store.checkOrdering('acct:pi_2', t(1))).toEqual({ stale: false });
      }));
  });
}

contract('memory', async (fn) => {
  let offset = 0;
  const store = new MemoryStore({ now: () => Date.now() + offset });
  await fn({ store, expireLocks: async () => void (offset += 120_000) });
});

contract('postgres', (fn) =>
  withSchema(async (pool) => {
    const store = new PostgresStore(pool);
    await store.migrate();
    await fn({
      store,
      expireLocks: async () => void (await pool.query(`UPDATE webhook_inbox SET locked_until = now() - interval '1 second'`)),
    });
  }),
);

describe('postgres store under concurrency', () => {
  it('gives the lock to exactly one of many concurrent deliveries', () =>
    withSchema(async (pool) => {
      const store = new PostgresStore(pool);
      await store.migrate();
      const results = await Promise.all(
        Array.from({ length: 20 }, () => store.begin({ provider: 'stripe', eventId: 'evt_race', eventType: 't', lockMs: 60_000 })),
      );
      expect(results.filter((r) => r.outcome === 'acquired')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'locked')).toHaveLength(19);
    }));

  it('stores the payload and error for debugging', () =>
    withSchema(async (pool) => {
      const store = new PostgresStore(pool, { table: 'hooks' });
      await store.migrate();
      await store.begin({ provider: 'stripe', eventId: 'evt_9', eventType: 'charge.refunded', payload: { amount: 500 }, lockMs: 1000 });
      await store.fail('stripe', 'evt_9', 'Error: ledger locked', false);
      const { rows } = await pool.query('SELECT status, payload, last_error, attempts FROM hooks');
      expect(rows[0]).toEqual({ status: 'failed', payload: { amount: 500 }, last_error: 'Error: ledger locked', attempts: 1 });
    }));

  it('rejects unsafe table names', () => {
    expect(() => new PostgresStore({ query: async () => ({ rows: [], rowCount: 0 }) }, { table: 'x; drop table y' })).toThrow(/Invalid table/);
  });
});
