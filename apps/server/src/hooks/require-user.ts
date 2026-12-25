/**
 * preHandler: the route needs a signed-in account (401 otherwise).
 *
 * `requireUser()` answers with the type the account and agent routes have always used
 * ("unauthenticated"); `requireUser({ type: undefined })` with the generic UNAUTHORIZED.
 */
import type { preHandlerAsyncHookHandler } from 'fastify';
import { errorBody } from '../lib/http.ts';

export function requireUser(
  options: { type?: string } = { type: 'unauthenticated' },
): preHandlerAsyncHookHandler {
  return async (request, reply) => {
    if (!request.auth) {
      return reply.code(401).send(errorBody('Please sign in.', 401, options.type));
    }
    return undefined;
  };
}
