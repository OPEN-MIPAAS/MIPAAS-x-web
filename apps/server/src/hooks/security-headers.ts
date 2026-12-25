/**
 * onSend: standard security headers on every API response.
 *
 * JSON responses also get a deny-all Content-Security-Policy (the API never serves documents that
 * should run code). Responses are not cached unless a route says otherwise. HSTS is sent outside
 * development; nginx sets it again at the edge.
 */
import type { onSendHookHandler } from 'fastify';

export function securityHeaders(options: { hsts: boolean }): onSendHookHandler {
  return (_request, reply, payload, done) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('cross-origin-resource-policy', 'same-origin');
    if (!reply.hasHeader('cache-control')) {
      reply.header('cache-control', 'no-store');
    }
    const type = reply.getHeader('content-type');
    if (typeof type === 'string' && type.startsWith('application/json')) {
      reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    }
    if (options.hsts) {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    done(null, payload);
  };
}
