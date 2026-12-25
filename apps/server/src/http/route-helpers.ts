/**
 * Small helpers shared by route modules: request metadata, the current account, units of work,
 * streaming stored files and the session cookie.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.ts';
import type { User } from '../db/schema/index.ts';
import { inTransaction, readSession, type Session } from '../db/session.ts';
import { asInput, text, type Input } from '../lib/coerce.ts';
import type { FileStore } from '../lib/files.ts';
import { contentDisposition, errorBody } from '../lib/http.ts';
import { DEV_COOKIE, SECURE_COOKIE, sessionCookieName } from '../hooks/authenticate.ts';
import type { RequestMeta } from '../modules/audit/audit.service.ts';
import { REMEMBER_TTL_MS } from '../modules/auth/sessions.service.ts';

export function meta(request: FastifyRequest): RequestMeta {
  return { ip: request.ip, userAgent: request.headers['user-agent'] ?? null };
}


/** The signed-in account. Only call after a require-* hook has run. */
export function me(request: FastifyRequest): User {
  if (!request.auth) {
    throw new Error('route reached without an authenticated account');
  }
  return request.auth.user;
}


export function body(request: FastifyRequest): Input {
  return asInput(request.body);
}


export function query(request: FastifyRequest): Input {
  return asInput(request.query);
}


export function param(request: FastifyRequest, name: string): string {
  const value = asInput(request.params)[name];
  return typeof value === 'string' ? value : '';
}


/** Requests made on behalf of an AI assistant (the MIPAAS MCP server sends X-MIPAAS-Client: mcp). */
export function fromAiClient(request: FastifyRequest): boolean {
  return text(request.headers['x-mipaas-client']).toLowerCase() === 'mcp';
}


export function tx<T>(
  ctx: AppContext,
  request: FastifyRequest,
  work: (session: Session) => Promise<T>,
): Promise<T> {
  return inTransaction(ctx.database.db, request.log, work);
}


export function reader(ctx: AppContext, request: FastifyRequest): Session {
  return readSession(ctx.database.db, request.log);
}


/** Stream a stored file, or a 404 envelope when it is gone. Never cached, never sniffed. */
export async function sendStoredFile(
  reply: FastifyReply,
  store: FileStore,
  rel: string | null | undefined,
  contentType: string,
  filename: string,
  attachment: boolean,
): Promise<FastifyReply> {
  const stream = await store.open(rel);
  if (!stream) {
    return reply.code(404).send(errorBody('File not available.', 404));
  }
  return reply
    .header('content-type', contentType)
    .header('content-disposition', contentDisposition(filename, attachment))
    .header('cache-control', 'private, no-store')
    .send(stream);
}


export function setSessionCookie(
  reply: FastifyReply,
  ctx: AppContext,
  token: string,
  remember: boolean,
): void {
  // "Remember me" persists the cookie; otherwise it lasts for the browser session. Either way the
  // server-side expiry in user_sessions is what counts.
  void reply.setCookie(sessionCookieName(ctx.config.live), token, {
    httpOnly: true,
    secure: ctx.config.live,
    sameSite: 'lax',
    path: '/',
    ...(remember ? { maxAge: Math.floor(REMEMBER_TTL_MS / 1000) } : {}),
  });
}


export function clearSessionCookie(reply: FastifyReply): void {
  for (const name of [SECURE_COOKIE, DEV_COOKIE]) {
    void reply.clearCookie(name, {
      path: '/',
      sameSite: 'lax',
      ...(name === SECURE_COOKIE ? { secure: true } : {}),
    });
  }
}
