import { SignatureError } from './errors.js';
import { statusCodeFor, type Handler, type Inbox, type InboxEvent, type ProcessResult } from './inbox.js';
import { verifyPlaidWebhook, type PlaidKeyResolver, type PlaidWebhook } from './plaid.js';
import { verifyStripeWebhook, type StripeEvent } from './stripe.js';

export type HeaderMap = Record<string, string | string[] | undefined>;

export interface WebhookRequest {
  /** Exact bytes received. Never a re-serialized JSON object. */
  rawBody: string | Buffer;
  headers: HeaderMap;
}

export interface WebhookResponse {
  status: number;
  body: { received: boolean; status?: ProcessResult['status'] | 'ignored'; error?: string };
  /** Full outcome, for logging. Not sent to the provider. */
  result?: ProcessResult;
}

export type WebhookHandler = (req: WebhookRequest) => Promise<WebhookResponse>;

function header(headers: HeaderMap, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function toResponse(result: ProcessResult): WebhookResponse {
  const status = statusCodeFor(result.status);
  return {
    status,
    body: status >= 500 ? { received: false, status: result.status } : { received: true, status: result.status },
    result,
  };
}

function rejected(error: unknown): WebhookResponse {
  if (error instanceof SignatureError) {
    return { status: 400, body: { received: false, error: error.code } };
  }
  throw error;
}

export interface StripeHandlerOptions {
  inbox: Inbox;
  /** Endpoint signing secret(s), whsec_... Pass several while rotating. */
  secret: string | readonly string[];
  /** Handlers keyed by event type, e.g. "payment_intent.succeeded". */
  handlers: Partial<Record<string, Handler<StripeEvent>>>;
  toleranceSec?: number;
  /**
   * Ordering key for stale detection. Default: connected account + data.object.id,
   * compared by event.created. Return undefined to skip the check for an event.
   */
  orderingKey?: (event: StripeEvent) => string | undefined;
  now?: () => number;
}

/** Framework-free Stripe webhook handler: verify, dedupe, dispatch, map to an HTTP status. */
export function createStripeHandler(options: StripeHandlerOptions): WebhookHandler {
  const orderingKey =
    options.orderingKey ??
    ((event: StripeEvent) => (event.data?.object?.id ? `${event.account ?? 'platform'}:${event.data.object.id}` : undefined));

  return async (req) => {
    let event: StripeEvent;
    try {
      event = verifyStripeWebhook(req.rawBody, header(req.headers, 'stripe-signature'), options.secret, {
        toleranceSec: options.toleranceSec,
        now: options.now,
      });
    } catch (error) {
      return rejected(error);
    }

    const handler = options.handlers[event.type];
    // Unhandled types are acknowledged without a database write, so a broad
    // endpoint subscription does not fill the inbox table.
    if (!handler) return { status: 200, body: { received: true, status: 'ignored' } };

    const inboxEvent: InboxEvent<StripeEvent> = {
      provider: 'stripe',
      id: event.id,
      type: event.type,
      payload: event,
      occurredAt: new Date(event.created * 1000),
      orderingKey: orderingKey(event),
    };
    return toResponse(await options.inbox.process(inboxEvent, handler));
  };
}

export interface PlaidHandlerOptions {
  inbox: Inbox;
  getKey: PlaidKeyResolver;
  /** Handlers keyed by "WEBHOOK_TYPE.WEBHOOK_CODE", e.g. "TRANSFER.TRANSFER_EVENTS_UPDATE". */
  handlers: Partial<Record<string, Handler<PlaidWebhook>>>;
  maxAgeSec?: number;
  now?: () => number;
}

/**
 * Framework-free Plaid webhook handler. Plaid webhooks carry no event id, so the
 * SHA-256 of the body (already signed in the JWT) is used as the dedupe key.
 * A retry of the same delivery has the same body, so it dedupes correctly.
 */
export function createPlaidHandler(options: PlaidHandlerOptions): WebhookHandler {
  return async (req) => {
    let verified: Awaited<ReturnType<typeof verifyPlaidWebhook>>;
    try {
      verified = await verifyPlaidWebhook(req.rawBody, header(req.headers, 'plaid-verification'), {
        getKey: options.getKey,
        maxAgeSec: options.maxAgeSec,
        now: options.now,
      });
    } catch (error) {
      return rejected(error);
    }

    const { body, bodySha256 } = verified;
    const type = `${body.webhook_type}.${body.webhook_code}`;
    const handler = options.handlers[type];
    if (!handler) return { status: 200, body: { received: true, status: 'ignored' } };

    return toResponse(
      await options.inbox.process({ provider: 'plaid', id: bodySha256, type, payload: body }, handler),
    );
  };
}
