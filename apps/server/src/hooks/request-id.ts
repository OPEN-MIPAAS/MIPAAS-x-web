/**
 * Request ids. An incoming X-Request-ID (from nginx or another service) is kept only when it is a
 * short, safe token, so it can never inject text into logs; otherwise a new id is generated. The
 * id is bound to every log line of the request and echoed in the response.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest, onSendHookHandler } from 'fastify';
import type { IncomingMessage } from 'node:http';

const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/u;

/** Fastify `genReqId` option. */
export function genReqId(request: IncomingMessage): string {
  const incoming = request.headers['x-request-id'];
  return typeof incoming === 'string' && SAFE_ID.test(incoming) ? incoming : randomUUID().replaceAll('-', '');
}


/** onSend: echo the request id. */
export const exposeRequestId: onSendHookHandler = (
  request: FastifyRequest,
  reply: FastifyReply,
  payload,
  done,
) => {
  reply.header('x-request-id', request.id);
  done(null, payload);
};
