import { describe, expect, it, vi } from 'vitest';
import { MemoryStore, createInbox, statusCodeFor } from '../src/index.js';

const event = (id = 'evt_1') => ({ provider: 'stripe', id, type: 'charge.succeeded', payload: { id } });

describe('createInbox', () => {
  it('runs the handler once and dedupes redeliveries', async () => {
    const inbox = createInbox({ store: new MemoryStore() });
    const handler = vi.fn();
    expect(await inbox.process(event(), handler)).toEqual({ status: 'processed', attempt: 1 });
    expect(await inbox.process(event(), handler)).toEqual({ status: 'duplicate' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('marks failures so the provider retry runs the handler again', async () => {
    const store = new MemoryStore();
    const inbox = createInbox({ store });
    const handler = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined);
    const first = await inbox.process(event(), handler);
    expect(first.status).toBe('failed');
    expect(store.get('stripe', 'evt_1')?.lastError).toBe('Error: db down');
    expect(await inbox.process(event(), handler)).toEqual({ status: 'processed', attempt: 2 });
    expect(handler.mock.calls[1]?.[1]).toMatchObject({ attempt: 2 });
  });

  it('returns in_progress while another delivery holds the lock', async () => {
    const inbox = createInbox({ store: new MemoryStore() });
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const first = inbox.process(event(), () => slow);
    expect(await inbox.process(event(), vi.fn())).toEqual({ status: 'in_progress' });
    release();
    expect((await first).status).toBe('processed');
  });

  it('dead letters after maxAttempts and then acknowledges', async () => {
    const onDeadLetter = vi.fn();
    const onError = vi.fn();
    const inbox = createInbox({ store: new MemoryStore(), maxAttempts: 2, onDeadLetter, onError });
    const failing = () => {
      throw new Error('bad payload');
    };
    expect((await inbox.process(event(), failing)).status).toBe('failed');
    expect((await inbox.process(event(), failing)).status).toBe('dead');
    expect(await inbox.process(event(), failing)).toEqual({ status: 'duplicate' });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onDeadLetter).toHaveBeenCalledTimes(1);
  });

  it('passes stale=true for an older event on the same ordering key', async () => {
    const inbox = createInbox({ store: new MemoryStore() });
    const seen: boolean[] = [];
    const h = (_: unknown, ctx: { stale: boolean }) => void seen.push(ctx.stale);
    await inbox.process({ ...event('evt_new'), orderingKey: 'pi_1', occurredAt: new Date(2000) }, h);
    await inbox.process({ ...event('evt_old'), orderingKey: 'pi_1', occurredAt: new Date(1000) }, h);
    expect(seen).toEqual([false, true]);
  });

  it('does not store payloads when storePayload is false', async () => {
    const store = new MemoryStore();
    await createInbox({ store, storePayload: false }).process(event(), vi.fn());
    expect(store.get('stripe', 'evt_1')?.payload).toBeNull();
  });

  it('maps outcomes to HTTP status codes', () => {
    expect(statusCodeFor('processed')).toBe(200);
    expect(statusCodeFor('duplicate')).toBe(200);
    expect(statusCodeFor('dead')).toBe(200);
    expect(statusCodeFor('in_progress')).toBe(409);
    expect(statusCodeFor('failed')).toBe(500);
  });
});
