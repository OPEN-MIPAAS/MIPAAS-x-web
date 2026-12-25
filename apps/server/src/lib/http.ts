/**
 * The response envelope every API route uses (unchanged from the Flask API, so the web app, the
 * desktop app and the chat service keep working):
 *
 *   success  { "success": true,  "data": { ... } }
 *   failure  { "success": false, "error": { "code": 404, "type": "NOT_FOUND", "message": "..." } }
 */
import type { FastifyReply } from 'fastify';

const ERROR_TYPES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
};

export interface ErrorBody {
  success: false;
  error: { code: number; type: string; message: string };
}

export function errorBody(message: string, status: number, type?: string): ErrorBody {
  return { success: false, error: { code: status, type: type ?? ERROR_TYPES[status] ?? 'ERROR', message } };
}


export function ok(reply: FastifyReply, data: unknown, status = 200): FastifyReply {
  return reply.code(status).send({ success: true, data });
}


export function fail(reply: FastifyReply, message: string, status = 400, type?: string): FastifyReply {
  return reply.code(status).send(errorBody(message, status, type));
}


/** 429 with Retry-After (seconds). */
export function tooMany(
  reply: FastifyReply,
  waitSeconds: number,
  message = 'Too many attempts. Please wait a few minutes and try again.',
  type = 'locked',
): FastifyReply {
  return reply
    .code(429)
    .header('retry-after', String(waitSeconds))
    .send(errorBody(message, 429, type));
}


/**
 * Content-Disposition for a stored file (RFC 6266 with the RFC 8187 `filename*` form), so a
 * user-supplied file name can never inject header text and non-ASCII names survive.
 */
export function contentDisposition(filename: string, attachment: boolean): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const encoded = encodeURIComponent(filename).replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return `${attachment ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
