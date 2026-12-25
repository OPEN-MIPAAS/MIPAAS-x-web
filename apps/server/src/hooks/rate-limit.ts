/**
 * preHandler factory: apply a named rate limit (modules/security/rate-limiter.ts) to a route.
 *
 *   preHandler: [rateLimit(ctx, 'message', (req) => req.auth?.user.id ?? req.ip, ...)]
 *
 * When the limit is reached the route answers 429 with Retry-After; the identity function decides
 * who shares a budget (an account, an e-mail address with an IP, ...).
 */
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { AppContext } from '../context.ts';
import { errorBody } from '../lib/http.ts';
import type { LimitScope } from '../modules/security/rate-limiter.ts';

export function rateLimit(
  ctx: AppContext,
  scope: LimitScope,
  identity: (request: FastifyRequest) => string,
  message = 'Too many attempts. Please wait a few minutes and try again.',
  type = 'locked',
): preHandlerAsyncHookHandler {
  return async (request, reply) => {
    const wait = await ctx.limiter.hit(scope, identity(request));
    if (wait > 0) {
      return reply
        .code(429)
        .header('retry-after', String(wait))
        .send(errorBody(message, 429, type));
    }
    return undefined;
  };
}


/** Check a limit inside a handler (when the identity is only known after reading the body). */
export async function limited(ctx: AppContext, scope: LimitScope, identity: string): Promise<number> {
  return ctx.limiter.hit(scope, identity);
}
