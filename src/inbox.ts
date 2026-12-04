import type { InboxStore } from './store.js';

export interface InboxEvent<P = unknown> {
  provider: string;
  id: string;
  type: string;
  payload: P;
  /** When the provider says the event happened. Needed for stale detection. */
  occurredAt?: Date;
  /** Events with the same key are compared by occurredAt, e.g. the Stripe object id. */
  orderingKey?: string;
}

export interface HandlerContext {
  /** 1 on first delivery, then 2, 3... across provider retries. */
  attempt: number;
  /**
   * True when a newer event for the same ordering key was already seen.
   * Typical handling: skip it, or refetch the object from the provider API.
   */
  stale: boolean;
}

export type Handler<P = unknown> = (payload: P, ctx: HandlerContext & { event: InboxEvent<P> }) => Promise<void> | void;

export type ProcessStatus = 'processed' | 'duplicate' | 'in_progress' | 'failed' | 'dead';

export interface ProcessResult {
  status: ProcessStatus;
  attempt?: number;
  error?: unknown;
}

export interface InboxOptions {
  store: InboxStore;
  /** Lock duration while a handler runs. Default 60s. Keep it above your slowest handler. */
  lockMs?: number;
  /** After this many failed attempts the event is dead lettered and acknowledged. Default 10. */
  maxAttempts?: number;
  /** Save the payload with the event record, for debugging and replays. Default true. */
  storePayload?: boolean;
  onError?: (error: unknown, event: InboxEvent, attempt: number) => void;
  onDeadLetter?: (error: unknown, event: InboxEvent) => void;
}

export interface Inbox {
  process<P>(event: InboxEvent<P>, handler: Handler<P>): Promise<ProcessResult>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 2000);
  return String(error).slice(0, 2000);
}

export function createInbox(options: InboxOptions): Inbox {
  const lockMs = options.lockMs ?? 60_000;
  const maxAttempts = options.maxAttempts ?? 10;
  const storePayload = options.storePayload ?? true;
  const { store } = options;

  return {
    async process(event, handler) {
      const begin = await store.begin({
        provider: event.provider,
        eventId: event.id,
        eventType: event.type,
        payload: storePayload ? event.payload : undefined,
        lockMs,
      });
      if (begin.outcome === 'duplicate') return { status: 'duplicate' };
      if (begin.outcome === 'locked') return { status: 'in_progress' };

      const attempt = begin.attempt;
      try {
        let stale = false;
        if (event.orderingKey && event.occurredAt) {
          ({ stale } = await store.checkOrdering(event.orderingKey, event.occurredAt));
        }
        await handler(event.payload, { attempt, stale, event });
      } catch (error) {
        const dead = attempt >= maxAttempts;
        await store.fail(event.provider, event.id, errorMessage(error), dead);
        options.onError?.(error, event, attempt);
        if (dead) {
          options.onDeadLetter?.(error, event);
          return { status: 'dead', attempt, error };
        }
        return { status: 'failed', attempt, error };
      }
      await store.complete(event.provider, event.id);
      return { status: 'processed', attempt };
    },
  };
}

/** HTTP status to send back to the provider for each outcome. */
export function statusCodeFor(status: ProcessStatus): number {
  switch (status) {
    case 'processed':
    case 'duplicate':
    case 'dead':
      return 200;
    case 'in_progress':
      return 409;
    case 'failed':
      return 500;
  }
}
