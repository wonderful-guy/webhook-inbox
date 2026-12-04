import type { BeginInput, BeginResult, InboxStore } from '../store.js';

export type EventStatus = 'processing' | 'done' | 'failed' | 'dead';

export interface MemoryRecord {
  provider: string;
  eventId: string;
  eventType: string;
  status: EventStatus;
  attempts: number;
  lockedUntil: number;
  lastError: string | null;
  payload: unknown;
}

/** In-process store for tests and single-instance apps. Data is lost on restart. */
export class MemoryStore implements InboxStore {
  readonly records = new Map<string, MemoryRecord>();
  private readonly ordering = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  private key(provider: string, eventId: string): string {
    return `${provider}\u0000${eventId}`;
  }

  get(provider: string, eventId: string): MemoryRecord | undefined {
    return this.records.get(this.key(provider, eventId));
  }

  async begin(input: BeginInput): Promise<BeginResult> {
    const key = this.key(input.provider, input.eventId);
    const now = this.now();
    const existing = this.records.get(key);
    if (!existing) {
      this.records.set(key, {
        provider: input.provider,
        eventId: input.eventId,
        eventType: input.eventType,
        status: 'processing',
        attempts: 1,
        lockedUntil: now + input.lockMs,
        lastError: null,
        payload: input.payload ?? null,
      });
      return { outcome: 'acquired', attempt: 1 };
    }
    if (existing.status === 'done' || existing.status === 'dead') return { outcome: 'duplicate' };
    if (existing.status === 'processing' && existing.lockedUntil > now) return { outcome: 'locked' };
    existing.status = 'processing';
    existing.attempts += 1;
    existing.lockedUntil = now + input.lockMs;
    return { outcome: 'acquired', attempt: existing.attempts };
  }

  async complete(provider: string, eventId: string): Promise<void> {
    const rec = this.get(provider, eventId);
    if (rec) {
      rec.status = 'done';
      rec.lastError = null;
    }
  }

  async fail(provider: string, eventId: string, error: string, dead: boolean): Promise<void> {
    const rec = this.get(provider, eventId);
    if (rec) {
      rec.status = dead ? 'dead' : 'failed';
      rec.lastError = error;
    }
  }

  async checkOrdering(orderingKey: string, occurredAt: Date): Promise<{ stale: boolean }> {
    const at = occurredAt.getTime();
    const prev = this.ordering.get(orderingKey);
    if (prev === undefined || at >= prev) {
      this.ordering.set(orderingKey, at);
      return { stale: false };
    }
    return { stale: true };
  }
}
