/**
 * The audit trail (`audit_logs`): who did what, to which record, from where, and whether it was
 * allowed. Details are stored as bounded JSON so one oversized entry can never break the
 * administrator's audit page.
 */
import type { Session } from '../../db/session.ts';
import { auditLogs } from '../../db/schema/index.ts';
import { boundedJson } from '../../lib/json.ts';

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface AuditEntry {
  action: string;
  meta: RequestMeta;
  user?: { id: string; username?: string; email?: string } | null;
  username?: string | null;
  status?: 'success' | 'failure' | 'denied';
  resourceType?: string;
  resourceId?: string | null;
  details?: Record<string, unknown> | null;
}

export async function recordAudit(session: Session, entry: AuditEntry): Promise<void> {
  await session.db.insert(auditLogs).values({
    userId: entry.user?.id ?? null,
    username: (entry.user?.username ?? entry.user?.email ?? entry.username ?? null)?.slice(0, 100) ?? null,
    action: entry.action.slice(0, 100),
    resourceType: (entry.resourceType ?? 'auth').slice(0, 100),
    resourceId: entry.resourceId?.slice(0, 100) ?? null,
    status: entry.status ?? 'success',
    ipAddress: entry.meta.ip?.slice(0, 50) ?? null,
    userAgent: entry.meta.userAgent?.slice(0, 255) || null,
    detailsJson: entry.details ? boundedJson(entry.details) : null,
  });
}
