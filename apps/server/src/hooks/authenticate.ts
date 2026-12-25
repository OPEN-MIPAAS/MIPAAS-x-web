/**
 * onRequest: resolve the session for this request, once.
 *
 * The session token arrives as the HttpOnly cookie (web) or as `Authorization: Bearer` (desktop
 * app, MCP server). `request.auth` is the signed-in account or null; the route-level hooks
 * (require-*.ts) decide what a route needs. A database error is treated as signed out, never as
 * signed in.
 */
import type { FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import type { AppContext } from '../context.ts';
import { resolveSession } from '../modules/auth/sessions.service.ts';

/** `__Host-` prefix in production (Secure, Path=/, no Domain), as the OWASP cheat sheet recommends. */
export const SECURE_COOKIE = '__Host-mipaas_session';
export const DEV_COOKIE = 'mipaas_session';

export function sessionCookieName(live: boolean): string {
  return live ? SECURE_COOKIE : DEV_COOKIE;
}


/** The token and how it arrived, or null. */
export function sessionToken(request: FastifyRequest): { token: string; via: 'cookie' | 'bearer' } | null {
  const cookie = request.cookies[SECURE_COOKIE] ?? request.cookies[DEV_COOKIE];
  if (cookie) {
    return { token: cookie, via: 'cookie' };
  }
  const header = request.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    return token ? { token, via: 'bearer' } : null;
  }
  return null;
}


export function authenticate(ctx: AppContext): onRequestAsyncHookHandler {
  return async (request) => {
    request.auth = null;
    const found = sessionToken(request);
    if (!found) {
      return;
    }
    try {
      const resolved = await resolveSession(ctx.database.db, found.token);
      if (resolved) {
        request.auth = {
          user: resolved.user,
          sessionId: resolved.session.id,
          token: found.token,
          via: found.via,
        };
      }
    } catch (error) {
      request.log.warn({ err: error }, 'session_lookup_failed');
    }
  };
}
