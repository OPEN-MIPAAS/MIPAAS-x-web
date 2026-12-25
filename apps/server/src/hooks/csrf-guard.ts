/**
 * onRequest: cross-site request forgery guard for state-changing requests.
 *
 * Policy from the OWASP CSRF Prevention Cheat Sheet:
 *   1. Fetch Metadata first: reject `Sec-Fetch-Site: cross-site`; allow same-origin and none
 *      (user-initiated); for same-site, require an allow-listed Origin.
 *   2. Without Fetch Metadata, verify Origin against the allow-list.
 *   3. A request that carries the session cookie but neither header is rejected (fail-safe):
 *      browsers always send one of them, and non-browser clients authenticate with a bearer token.
 * Bearer-token requests carry no ambient credentials and are not subject to CSRF.
 * SameSite=Lax on the cookie stays in place as defence in depth.
 */
import type { onRequestHookHandler } from 'fastify';
import { errorBody } from '../lib/http.ts';
import { DEV_COOKIE, SECURE_COOKIE } from './authenticate.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function originOf(value: string | undefined): string | null {
  if (!value || value === 'null') {
    return null;
  }
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}


export function csrfGuard(allowedOrigins: readonly string[]): onRequestHookHandler {
  const allowed = new Set(allowedOrigins.map(originOf).filter((o): o is string => o !== null));

  return (request, reply, done) => {
    if (SAFE_METHODS.has(request.method) || request.auth?.via === 'bearer') {
      done();
      return;
    }
    const site = request.headers['sec-fetch-site'];
    const origin = originOf(request.headers.origin);
    const hasCookie = Boolean(request.cookies[SECURE_COOKIE] ?? request.cookies[DEV_COOKIE]);

    let verdict: boolean;
    if (site === 'same-origin' || site === 'none') {
      verdict = true;
    } else if (site === 'cross-site') {
      verdict = false;
    } else if (origin) {
      verdict = allowed.has(origin);
    } else {
      // No Fetch Metadata and no Origin: only acceptable when no session cookie is involved.
      verdict = !hasCookie;
    }

    if (verdict) {
      done();
      return;
    }
    request.log.warn({ site, origin }, 'csrf_rejected');
    void reply
      .code(403)
      .send(errorBody('This request was blocked because it came from another site.', 403, 'csrf_rejected'));
  };
}
