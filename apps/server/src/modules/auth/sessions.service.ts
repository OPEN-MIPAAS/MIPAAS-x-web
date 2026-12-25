/**
 * Sign-in sessions (`user_sessions`).
 *
 * A session is a random 256-bit bearer token; only its SHA-256 is stored. The web app receives it
 * as an HttpOnly cookie, the desktop app in the response body. The server-side expiry is
 * authoritative (12 hours, or 30 days with "remember me"); revoking a row ends the session
 * everywhere at once.
 */
import { and, desc, eq, ne } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import { userSessions, users, type User, type UserSession } from '../../db/schema/index.ts';
import { newToken, sha256Hex } from '../../lib/crypto/tokens.ts';
import { iso } from '../../lib/time.ts';
import type { RequestMeta } from '../audit/audit.service.ts';
import { notify } from '../notifications/notify.service.ts';

export const SESSION_TTL_MS = 12 * 3600_000;
export const REMEMBER_TTL_MS = 30 * 24 * 3600_000;
/** Refresh last_seen_at at most every five minutes, so reads stay cheap at scale. */
const TOUCH_INTERVAL_MS = 5 * 60_000;

export type ClientKind = 'web' | 'desktop';

export interface ResolvedSession {
  user: User;
  session: UserSession;
}

function deviceLabel(meta: RequestMeta): string {
  const ua = (meta.userAgent ?? '').toLowerCase();
  const kind =
    ua.includes('mobile') || ua.includes('android') || ua.includes('iphone')
      ? 'a phone'
      : ua.includes('mipaas-desktop') || ua.includes('tauri')
        ? 'the desktop app'
        : 'a browser';
  return `${kind} at ${meta.ip ?? 'an unknown address'}`;
}


async function isNewDevice(db: Database, userId: string, meta: RequestMeta): Promise<boolean> {
  const recent = await db
    .select({ ip: userSessions.ipAddress, agent: userSessions.userAgent })
    .from(userSessions)
    .where(eq(userSessions.userId, userId))
    .orderBy(desc(userSessions.createdAt))
    .limit(50);
  if (recent.length === 0) {
    return false; // the first sign-in ever (registration)
  }
  const agent = meta.userAgent?.slice(0, 255) || null;
  return !recent.some((row) => row.ip === meta.ip && row.agent === agent);
}


export async function openSession(
  ctx: AppContext,
  session: Session,
  user: User,
  meta: RequestMeta,
  options: { remember?: boolean; client?: ClientKind } = {},
): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (options.remember ? REMEMBER_TTL_MS : SESSION_TTL_MS));
  const newDevice = await isNewDevice(session.db, user.id, meta);
  await session.db.insert(userSessions).values({
    userId: user.id,
    tokenHash: sha256Hex(token),
    ipAddress: meta.ip?.slice(0, 50) ?? null,
    userAgent: meta.userAgent?.slice(0, 255) || null,
    client: options.client ?? 'web',
    lastSeenAt: now,
    expiresAt,
  });
  await session.db.update(users).set({ lastLoginAt: now }).where(eq(users.id, user.id));
  if (newDevice) {
    await notify(
      ctx,
      session,
      user.id,
      'account.security',
      'New sign-in to your account',
      `Signed in from ${deviceLabel(meta)}. If this wasn't you, change your password and sign out other devices.`,
      { link: '/account', severity: 'warning' },
    );
  }
  return { token, expiresAt };
}


/** The active user and session for a token, or null. One indexed join per request. */
export async function resolveSession(db: Database, token: string | null): Promise<ResolvedSession | null> {
  if (!token) {
    return null;
  }
  const [row] = await db
    .select({ session: userSessions, user: users })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(eq(userSessions.tokenHash, sha256Hex(token)));
  if (!row || row.session.isRevoked || row.session.expiresAt.getTime() <= Date.now() || !row.user.isActive) {
    return null;
  }
  const lastSeen = row.session.lastSeenAt?.getTime() ?? 0;
  if (Date.now() - lastSeen > TOUCH_INTERVAL_MS) {
    await db.update(userSessions).set({ lastSeenAt: new Date() }).where(eq(userSessions.id, row.session.id));
  }
  return row;
}


/** Revoke the session behind a token; returns its user when one was revoked. */
export async function revokeSession(db: Database, token: string | null): Promise<User | null> {
  if (!token) {
    return null;
  }
  const [revoked] = await db
    .update(userSessions)
    .set({ isRevoked: true })
    .where(and(eq(userSessions.tokenHash, sha256Hex(token)), eq(userSessions.isRevoked, false)))
    .returning({ userId: userSessions.userId });
  if (!revoked) {
    return null;
  }
  const [user] = await db.select().from(users).where(eq(users.id, revoked.userId));
  return user ?? null;
}


export async function revokeAllSessions(db: Database, userId: string): Promise<number> {
  const rows = await db
    .update(userSessions)
    .set({ isRevoked: true })
    .where(and(eq(userSessions.userId, userId), eq(userSessions.isRevoked, false)))
    .returning({ id: userSessions.id });
  return rows.length;
}


export async function revokeOtherSessions(
  db: Database,
  userId: string,
  keepToken: string | null,
): Promise<number> {
  const rows = await db
    .update(userSessions)
    .set({ isRevoked: true })
    .where(
      and(
        eq(userSessions.userId, userId),
        eq(userSessions.isRevoked, false),
        keepToken ? ne(userSessions.tokenHash, sha256Hex(keepToken)) : undefined,
      ),
    )
    .returning({ id: userSessions.id });
  return rows.length;
}


export async function revokeSessionById(db: Database, userId: string, sessionId: string): Promise<boolean> {
  const rows = await db
    .update(userSessions)
    .set({ isRevoked: true })
    .where(
      and(eq(userSessions.id, sessionId), eq(userSessions.userId, userId), eq(userSessions.isRevoked, false)),
    )
    .returning({ id: userSessions.id });
  return rows.length === 1;
}


export async function listSessions(db: Database, userId: string, currentToken: string | null) {
  const currentHash = currentToken ? sha256Hex(currentToken) : null;
  const rows = await db
    .select()
    .from(userSessions)
    .where(and(eq(userSessions.userId, userId), eq(userSessions.isRevoked, false)))
    .orderBy(desc(userSessions.createdAt))
    .limit(50);
  const now = Date.now();
  return rows
    .filter((s) => s.expiresAt.getTime() > now)
    .map((s) => ({
      id: s.id,
      client: s.client ?? 'web',
      ip_address: s.ipAddress,
      user_agent: s.userAgent,
      created_at: iso(s.createdAt),
      last_seen_at: iso(s.lastSeenAt),
      expires_at: iso(s.expiresAt),
      current: s.tokenHash === currentHash,
    }));
}
