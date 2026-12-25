/**
 * preHandler: verified clinicians only (doctor, radiologist, admin), optionally with a permission.
 * A doctor whose licence is still being verified gets a distinct code so the clients can say so.
 */
import type { preHandlerAsyncHookHandler } from 'fastify';
import { errorBody } from '../lib/http.ts';
import { hasPermission, roleOf, WORKSTATION_ROLES, type Permission } from '../modules/rbac/rbac.ts';

export function requireClinician(
  permission?: Permission,
  denied = "You don't have permission to do that.",
): preHandlerAsyncHookHandler {
  return async (request, reply) => {
    if (!request.auth) {
      return reply.code(401).send(errorBody('Please sign in.', 401));
    }
    const role = roleOf(request.auth.user.role);
    if (!WORKSTATION_ROLES.has(role)) {
      return role === 'doctor_pending'
        ? reply
            .code(403)
            .send(errorBody('Your doctor account is still being verified.', 403, 'VERIFICATION_PENDING'))
        : reply.code(403).send(errorBody('This panel is for verified doctors only.', 403));
    }
    if (permission && !hasPermission(role, permission)) {
      return reply.code(403).send(errorBody(denied, 403));
    }
    return undefined;
  };
}
