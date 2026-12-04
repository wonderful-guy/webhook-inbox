import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  MemoryStore,
  createInbox,
  createPlaidHandler,
  createStripeHandler,
  signStripePayload,
  toExpress,
  toFetchHandler,
} from '../src/index.js';
import { plaidJwt, plaidKeys, stripeEvent } from './helpers.js';

const secret = 'whsec_test';
const sign = (body: string) => signStripePayload(body, secret, Math.floor(Date.now() / 1000));

function stripeApp(handlers: Parameters<typeof createStripeHandler>[0]['handlers']) {
  const store = new MemoryStore();
  const handler = createStripeHandler({ inbox: createInbox({ store }), secret, handlers });
  const app = express();
  app.post('/stripe', express.raw({ type: 'application/json' }), toExpress(handler));
  app.post('/wrong', express.json(), toExpress(handler));
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });
  return { app, store };
}

describe('createStripeHandler + Express', () => {
  it('processes a signed event once and acknowledges the redelivery', async () => {
    const onSucceeded = vi.fn();
    const { app, store } = stripeApp({ 'payment_intent.succeeded': onSucceeded });
    const body = JSON.stringify(stripeEvent());
    const send = () => request(app).post('/stripe').set('content-type', 'application/json').set('stripe-signature', sign(body)).send(body);

    const first = await send();
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ received: true, status: 'processed' });
    const second = await send();
    expect(second.body).toEqual({ received: true, status: 'duplicate' });
    expect(onSucceeded).toHaveBeenCalledTimes(1);
    expect(onSucceeded.mock.calls[0]?.[0]).toMatchObject({ id: 'evt_1', data: { object: { amount: 1250 } } });
    expect(store.get('stripe', 'evt_1')?.status).toBe('done');
  });

  it('answers 400 for a bad signature and never calls the handler', async () => {
    const handler = vi.fn();
    const { app } = stripeApp({ 'payment_intent.succeeded': handler });
    const res = await request(app)
      .post('/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}`)
      .send(JSON.stringify(stripeEvent()));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ received: false, error: 'no_matching_signature' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers 500 when the handler throws, so Stripe retries', async () => {
    const { app } = stripeApp({
      'payment_intent.succeeded': () => {
        throw new Error('ledger unavailable');
      },
    });
    const body = JSON.stringify(stripeEvent());
    const res = await request(app).post('/stripe').set('content-type', 'application/json').set('stripe-signature', sign(body)).send(body);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ received: false, status: 'failed' });
  });

  it('acknowledges unhandled event types without writing to the store', async () => {
    const { app, store } = stripeApp({});
    const body = JSON.stringify(stripeEvent({ type: 'customer.created' }));
    const res = await request(app).post('/stripe').set('content-type', 'application/json').set('stripe-signature', sign(body)).send(body);
    expect(res.body).toEqual({ received: true, status: 'ignored' });
    expect(store.records.size).toBe(0);
  });

  it('flags out-of-order events on the same object as stale', async () => {
    const seen: Array<[string, boolean]> = [];
    const { app } = stripeApp({
      'payment_intent.succeeded': (e, ctx) => void seen.push([e.id, ctx.stale]),
      'payment_intent.processing': (e, ctx) => void seen.push([e.id, ctx.stale]),
    });
    const newer = JSON.stringify(stripeEvent({ id: 'evt_b', created: 200 }));
    const older = JSON.stringify(stripeEvent({ id: 'evt_a', type: 'payment_intent.processing', created: 100 }));
    for (const body of [newer, older]) {
      await request(app).post('/stripe').set('content-type', 'application/json').set('stripe-signature', sign(body)).send(body);
    }
    expect(seen).toEqual([
      ['evt_b', false],
      ['evt_a', true],
    ]);
  });

  it('explains the raw body requirement when express.json() ran first', async () => {
    const { app } = stripeApp({});
    const body = JSON.stringify(stripeEvent());
    const res = await request(app).post('/wrong').set('content-type', 'application/json').set('stripe-signature', sign(body)).send(body);
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/express\.raw/);
  });
});

describe('createPlaidHandler + fetch adapter', () => {
  const { privateKey, jwk } = plaidKeys();
  const getKey = async () => jwk;
  const body = JSON.stringify({ webhook_type: 'TRANSFER', webhook_code: 'TRANSFER_EVENTS_UPDATE', environment: 'sandbox' });

  it('dedupes Plaid retries by body hash', async () => {
    const onTransfer = vi.fn();
    const handler = toFetchHandler(
      createPlaidHandler({ inbox: createInbox({ store: new MemoryStore() }), getKey, handlers: { 'TRANSFER.TRANSFER_EVENTS_UPDATE': onTransfer } }),
    );
    const call = () =>
      handler(new Request('http://x/plaid', { method: 'POST', body, headers: { 'plaid-verification': plaidJwt(body, privateKey) } }));
    const first = await call();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true, status: 'processed' });
    expect(await (await call()).json()).toEqual({ received: true, status: 'duplicate' });
    expect(onTransfer).toHaveBeenCalledTimes(1);
  });

  it('rejects a tampered body with 400', async () => {
    const handler = toFetchHandler(createPlaidHandler({ inbox: createInbox({ store: new MemoryStore() }), getKey, handlers: {} }));
    const res = await handler(
      new Request('http://x/plaid', { method: 'POST', body: body + ' ', headers: { 'Plaid-Verification': plaidJwt(body, privateKey) } }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ received: false, error: 'body_hash_mismatch' });
  });
});
