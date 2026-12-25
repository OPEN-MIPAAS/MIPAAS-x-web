/**
 * preHandler: patient accounts only. Every patient route reads and writes the caller's own rows.
 */
import type { preHandlerAsyncHookHandler } from 'fastify';
import { errorBody } from '../lib/http.ts';

export const requirePatient: preHandlerAsyncHookHandler = async (request, reply) => {
  if (!request.auth) {
    return reply.code(401).send(errorBody('Please sign in.', 401));
  }
  if (request.auth.user.role !== 'patient') {
    return reply.code(403).send(errorBody('This area is for patient accounts.', 403));
  }
  return undefined;
};
