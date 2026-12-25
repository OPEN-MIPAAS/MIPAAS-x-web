/**
 * preHandler: the account must hold an RBAC permission (administration routes).
 *
 * Denials are written to the audit trail, and so are allowed uses of the most sensitive
 * permissions, so an administrator's actions can be reviewed.
 */
import type { preHandlerAsyncHookHandler } from 'fastify';
import type { AppContext } from '../context.ts';
import { readSession } from '../db/session.ts';
import { errorBody } from '../lib/http.ts';
import { recordAudit } from '../modules/audit/audit.service.ts';
import { hasPermission, roleOf, type Permission } from '../modules/rbac/rbac.ts';

const AUDITED_WHEN_ALLOWED = new Set<Permission>([
  'jobs:delete',
  'users:manage',
  'models:manage',
  'reports:sign',
]);

export function requirePermission(ctx: AppContext, permission: Permission): preHandlerAsyncHookHandler {
  return async (request, reply) => {
    const meta = { ip: request.ip, userAgent: request.headers['user-agent'] ?? null };
    const session = readSession(ctx.database.db, request.log);
    const user = request.auth?.user ?? null;
    if (!user) {
      await recordAudit(session, {
        action: `perm:${permission}`,
        meta,
        status: 'denied',
        resourceType: 'rbac',
        resourceId: request.url.slice(0, 100),
        details: { reason: 'Unauthenticated access attempt' },
      });
      return reply.code(401).send(errorBody('Authentication required', 401));
    }
    const role = roleOf(user.role);
    const allowed = hasPermission(role, permission);
    if (!allowed || AUDITED_WHEN_ALLOWED.has(permission)) {
      await recordAudit(session, {
        action: `perm:${permission}`,
        meta,
        user,
        status: allowed ? 'success' : 'denied',
        resourceType: 'rbac',
        resourceId: request.url.slice(0, 100),
        details: { role, ...(allowed ? {} : { required_permission: permission }) },
      });
    }
    if (!allowed) {
      return reply
        .code(403)
        .send(
          errorBody(
            `Forbidden: Your role '${role}' does not possess the required permission '${permission}' for this action.`,
            403,
          ),
        );
    }
    return undefined;
  };
}
