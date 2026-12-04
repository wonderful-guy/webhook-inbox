import type { BeginInput, BeginResult, InboxStore } from '../store.js';

/** Anything with a node-postgres style query method: Pool, PoolClient or Client. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface PostgresStoreOptions {
  /** Table name prefix, optionally schema qualified. Default "webhook_inbox". */
  table?: string;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Invalid table name: ${name}`);
  return name
    .split('.')
    .map((part) => `"${part}"`)
    .join('.');
}

/** SQL that creates the inbox tables. Run it in a migration, or call store.migrate(). */
export function createInboxTablesSql(table = 'webhook_inbox'): string {
  const events = quoteIdent(table);
  const ordering = quoteIdent(`${table}_ordering`);
  return `
CREATE TABLE IF NOT EXISTS ${events} (
  provider      text        NOT NULL,
  event_id      text        NOT NULL,
  event_type    text        NOT NULL,
  status        text        NOT NULL CHECK (status IN ('processing', 'done', 'failed', 'dead')),
  attempts      integer     NOT NULL DEFAULT 1,
  locked_until  timestamptz,
  last_error    text,
  payload       jsonb,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  PRIMARY KEY (provider, event_id)
);
CREATE TABLE IF NOT EXISTS ${ordering} (
  ordering_key      text        PRIMARY KEY,
  last_occurred_at  timestamptz NOT NULL
);`;
}

/**
 * Postgres-backed store. The lock is taken with a single
 * INSERT ... ON CONFLICT DO UPDATE ... WHERE, so it is atomic without
 * explicit transactions or advisory locks.
 */
export class PostgresStore implements InboxStore {
  private readonly db: Queryable;
  private readonly table: string;
  private readonly events: string;
  private readonly ordering: string;

  constructor(db: Queryable, options: PostgresStoreOptions = {}) {
    this.db = db;
    this.table = options.table ?? 'webhook_inbox';
    this.events = quoteIdent(this.table);
    this.ordering = quoteIdent(`${this.table}_ordering`);
  }

  async migrate(): Promise<void> {
    await this.db.query(createInboxTablesSql(this.table));
  }

  async begin(input: BeginInput): Promise<BeginResult> {
    const payload = input.payload === undefined ? null : JSON.stringify(input.payload);
    const acquired = await this.db.query<{ attempts: number }>(
      `INSERT INTO ${this.events} AS e (provider, event_id, event_type, status, attempts, locked_until, payload)
       VALUES ($1, $2, $3, 'processing', 1, now() + ($4::int * interval '1 millisecond'), $5::jsonb)
       ON CONFLICT (provider, event_id) DO UPDATE
         SET status = 'processing',
             attempts = e.attempts + 1,
             locked_until = EXCLUDED.locked_until
       WHERE e.status = 'failed'
          OR (e.status = 'processing' AND e.locked_until < now())
       RETURNING attempts`,
      [input.provider, input.eventId, input.eventType, Math.round(input.lockMs), payload],
    );
    const row = acquired.rows[0];
    if (row) return { outcome: 'acquired', attempt: Number(row.attempts) };

    const existing = await this.db.query<{ status: string }>(
      `SELECT status FROM ${this.events} WHERE provider = $1 AND event_id = $2`,
      [input.provider, input.eventId],
    );
    const status = existing.rows[0]?.status;
    if (status === 'done' || status === 'dead') return { outcome: 'duplicate' };
    // 'processing' with a live lock. (A row that vanished in between is treated
    // the same way: the provider retries and the next attempt inserts it.)
    return { outcome: 'locked' };
  }

  async complete(provider: string, eventId: string): Promise<void> {
    await this.db.query(
      `UPDATE ${this.events}
         SET status = 'done', processed_at = now(), locked_until = NULL, last_error = NULL
       WHERE provider = $1 AND event_id = $2`,
      [provider, eventId],
    );
  }

  async fail(provider: string, eventId: string, error: string, dead: boolean): Promise<void> {
    await this.db.query(
      `UPDATE ${this.events}
         SET status = $3, locked_until = NULL, last_error = $4
       WHERE provider = $1 AND event_id = $2`,
      [provider, eventId, dead ? 'dead' : 'failed', error],
    );
  }

  async checkOrdering(orderingKey: string, occurredAt: Date): Promise<{ stale: boolean }> {
    const res = await this.db.query<{ last_occurred_at: Date }>(
      `INSERT INTO ${this.ordering} AS o (ordering_key, last_occurred_at)
       VALUES ($1, $2)
       ON CONFLICT (ordering_key) DO UPDATE
         SET last_occurred_at = GREATEST(o.last_occurred_at, EXCLUDED.last_occurred_at)
       RETURNING last_occurred_at`,
      [orderingKey, occurredAt],
    );
    const last = res.rows[0]?.last_occurred_at;
    return { stale: last !== undefined && new Date(last).getTime() > occurredAt.getTime() };
  }
}
