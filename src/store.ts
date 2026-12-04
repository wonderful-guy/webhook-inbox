export type BeginResult =
  /** This caller owns the event now and must call complete() or fail(). */
  | { outcome: 'acquired'; attempt: number }
  /** Already processed (or dead lettered). Acknowledge and do nothing. */
  | { outcome: 'duplicate' }
  /** Another worker holds a live lock on it. Ask the provider to retry later. */
  | { outcome: 'locked' };

export interface BeginInput {
  provider: string;
  eventId: string;
  eventType: string;
  payload?: unknown;
  /** How long the lock is valid. A crashed worker's lock expires after this. */
  lockMs: number;
}

/**
 * Persistence for the inbox. Implementations must make begin() atomic:
 * two concurrent calls for the same event must never both get 'acquired'
 * while the lock is live.
 */
export interface InboxStore {
  begin(input: BeginInput): Promise<BeginResult>;
  complete(provider: string, eventId: string): Promise<void>;
  /** Records a failure. `dead` means no more retries will be accepted. */
  fail(provider: string, eventId: string, error: string, dead: boolean): Promise<void>;
  /**
   * Moves the high-water mark for an ordering key forward and reports whether
   * `occurredAt` is older than an event already seen for that key.
   */
  checkOrdering(orderingKey: string, occurredAt: Date): Promise<{ stale: boolean }>;
}
