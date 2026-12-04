import type { HeaderMap, WebhookHandler } from './handlers.js';

/** Minimal shapes of Express req/res, so Express is not a runtime dependency. */
interface ExpressLikeRequest {
  body?: unknown;
  headers: HeaderMap;
}
interface ExpressLikeResponse {
  status(code: number): ExpressLikeResponse;
  json(body: unknown): unknown;
}
type Next = (err?: unknown) => void;

/**
 * Express adapter. Mount it behind `express.raw({ type: 'application/json' })`
 * so `req.body` is the raw Buffer:
 *
 *   app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), toExpress(stripe))
 */
export function toExpress(handler: WebhookHandler) {
  return async (req: ExpressLikeRequest, res: ExpressLikeResponse, next: Next): Promise<void> => {
    const body = req.body;
    if (!Buffer.isBuffer(body) && typeof body !== 'string') {
      next(
        new Error(
          'webhook-inbox needs the raw request body. Use express.raw({ type: "application/json" }) on this route, before express.json().',
        ),
      );
      return;
    }
    try {
      const out = await handler({ rawBody: body, headers: req.headers });
      res.status(out.status).json(out.body);
    } catch (error) {
      next(error);
    }
  };
}

/**
 * Adapter for Fetch API runtimes: Next.js route handlers, Hono, Bun, Deno.
 *
 *   export const POST = toFetchHandler(stripe)
 */
export function toFetchHandler(handler: WebhookHandler) {
  return async (request: Request): Promise<Response> => {
    const rawBody = Buffer.from(await request.arrayBuffer());
    const headers: HeaderMap = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const out = await handler({ rawBody, headers });
    return new Response(JSON.stringify(out.body), {
      status: out.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}
