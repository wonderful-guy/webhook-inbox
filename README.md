# webhook-inbox

[![CI](https://github.com/wonderful-guy/webhook-inbox/actions/workflows/ci.yml/badge.svg)](https://github.com/wonderful-guy/webhook-inbox/actions/workflows/ci.yml)

Idempotent webhook intake for Stripe and Plaid in Node: verify the signature, process each event once, retry safely, and spot events that arrive out of order.

Payment providers deliver webhooks at least once. The same event can arrive twice, two copies can arrive at the same time on two servers, and events for one object can arrive out of order. A handler that just runs on every request will credit a balance twice sooner or later. This library puts a small inbox table in front of your handlers so each event is owned by one worker, recorded when done, and retried only when it actually failed.

## Install

```sh
npm install github:wonderful-guy/webhook-inbox
```

(Not published to npm yet.) Zero runtime dependencies. Node 20+.

## Usage

```ts
import express from 'express';
import pg from 'pg';
import { PostgresStore, createInbox, createStripeHandler, toExpress } from 'webhook-inbox';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresStore(pool);
await store.migrate(); // or put createInboxTablesSql() in your migrations

const stripe = createStripeHandler({
  inbox: createInbox({ store, maxAttempts: 8 }),
  secret: process.env.STRIPE_WEBHOOK_SECRET!,
  handlers: {
    'payment_intent.succeeded': async (event, { attempt, stale }) => {
      if (stale) return; // a newer event for this PaymentIntent was already handled
      await creditLedger(event.data.object);
    },
    'charge.dispute.created': async (event) => {
      await freezePayout(event.data.object);
    },
  },
});

const app = express();
// The raw body is required for signature checks. Mount this before express.json().
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), toExpress(stripe));
```

Plaid works the same way:

```ts
import { createPlaidHandler, plaidKeyResolver } from 'webhook-inbox';

const plaid = createPlaidHandler({
  inbox,
  getKey: plaidKeyResolver({ clientId, secret, env: 'production' }),
  handlers: {
    'TRANSFER.TRANSFER_EVENTS_UPDATE': async () => syncTransferEvents(),
  },
});
app.post('/webhooks/plaid', express.raw({ type: 'application/json' }), toExpress(plaid));
```

Next.js route handlers (Node runtime), Hono, Bun or Deno:

```ts
export const POST = toFetchHandler(stripe);
```

## What the provider sees

| Situation | Response | Effect |
|---|---|---|
| Bad or missing signature, old timestamp | 400 | Handler never runs |
| First delivery, handler succeeds | 200 | Event marked done |
| Redelivery of a done event | 200 | Handler not called again |
| Same event still running on another worker | 409 | Provider retries later |
| Handler throws | 500 | Marked failed, next delivery retries it |
| Handler failed `maxAttempts` times | 200 | Dead lettered, `onDeadLetter` called |
| Event type with no handler | 200 | Nothing written |

## API

| Export | What it does |
|---|---|
| `verifyStripeWebhook(rawBody, header, secret, opts?)` | Checks `Stripe-Signature` (HMAC SHA-256, timing safe, 5 min tolerance, several secrets for rotation). Returns the event. |
| `verifyPlaidWebhook(rawBody, header, { getKey })` | Checks the `Plaid-Verification` JWT: ES256 only, key expiry, `iat` age, `request_body_sha256`. |
| `plaidKeyResolver(opts)` | Fetches and caches keys from Plaid's `/webhook_verification_key/get`. |
| `createInbox({ store, lockMs, maxAttempts, onError, onDeadLetter })` | The dedupe and retry core. Usable for any provider. |
| `createStripeHandler(opts)`, `createPlaidHandler(opts)` | Verify, dedupe and dispatch by event type. Return `{ status, body }`. |
| `toExpress(handler)`, `toFetchHandler(handler)` | Framework adapters. |
| `PostgresStore`, `MemoryStore` | Stores. Implement `InboxStore` for anything else. |
| `signStripePayload(body, secret, ts)` | Builds a valid signature header for your own tests. |

## Design notes

- **One atomic statement takes the lock.** `INSERT ... ON CONFLICT DO UPDATE ... WHERE status = 'failed' OR lock expired`. If it returns a row you own the event. No advisory locks, no transaction held open while your handler runs.
- **Locks expire.** If a worker dies mid-handler, its lock times out (`lockMs`, default 60s) and the next provider retry takes over with `attempt` incremented. Keep handlers idempotent anyway; the inbox narrows the window, it cannot make a crash atomic with your side effects.
- **409 for in-flight duplicates, not 200.** Acknowledging a duplicate while the first copy is still running would lose the event if that worker crashes.
- **Stale events are flagged, not dropped.** Stripe does not guarantee order. The inbox keeps a high-water mark of `created` per object and passes `stale: true` to the handler, which knows best whether to skip or refetch.
- **Plaid has no event id,** so the dedupe key is the SHA-256 of the body, which Plaid already signs in the JWT. A retried delivery has the same body.
- **Unhandled event types are not stored,** so a broad endpoint subscription does not fill the table.

## Tests

```sh
npm test   # needs Postgres; set DATABASE_URL or run one on localhost:5432
```

The store contract runs against both the memory and Postgres stores, including 20 concurrent deliveries of one event (exactly one wins the lock).

## Run it locally

### macOS

1. Install Node 22: `brew install node@22` (or [nvm](https://github.com/nvm-sh/nvm): `nvm install 22`).
2. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start it. (Or use Postgres.app or `brew install postgresql@16`.)
3. Run:

```sh
git clone https://github.com/wonderful-guy/webhook-inbox.git
cd webhook-inbox
npm install
./scripts/db-up.sh
export DATABASE_URL=postgres://postgres:postgres@localhost:54329/postgres
npm test
npm run build
```

### Windows (PowerShell)

1. Install Node 22: `winget install OpenJS.NodeJS.LTS` (or [nvm-windows](https://github.com/coreybutler/nvm-windows)).
2. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start it. (Or install Postgres from postgresql.org.)
3. Run:

```powershell
git clone https://github.com/wonderful-guy/webhook-inbox.git
cd webhook-inbox
npm install
.\scripts\db-up.ps1
$env:DATABASE_URL = "postgres://postgres:postgres@localhost:54329/postgres"
npm test
npm run build
```

### Linux

1. Install Node 22 (via [nvm](https://github.com/nvm-sh/nvm) or NodeSource) and Docker Engine with the compose plugin. (Or `sudo apt install postgresql`.)
2. Run:

```sh
git clone https://github.com/wonderful-guy/webhook-inbox.git
cd webhook-inbox
npm install
./scripts/db-up.sh
export DATABASE_URL=postgres://postgres:postgres@localhost:54329/postgres
npm test
npm run build
```

`./scripts/db-down.sh` stops and removes the test database. Any Postgres 14+ works: set `DATABASE_URL` to it instead of using Docker. Tests create random schemas and drop them afterwards.

## Author

Built by Roman Baranov. [LinkedIn](https://www.linkedin.com/in/deserwantus) · [Portfolio](https://wonderful-guy.github.io) · [GitHub](https://github.com/wonderful-guy)

## License

MIT © Roman Baranov
