/**
 * In-app notifications and their e-mail and text-message copies.
 *
 * `notify` inserts a notification inside the caller's transaction. When the user's preferences
 * allow it and the address is verified, an e-mail is queued (mail.service); when they have a
 * verified phone and allow it, a short text is queued after the commit. Texts say that something
 * happened and link to the app; they never carry clinical detail.
 */
import { and, count, desc, eq, isNull } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import { notificationPreferences, notifications, users, type Notification } from '../../db/schema/index.ts';
import { clamp } from '../../lib/coerce.ts';
import { parseJson } from '../../lib/json.ts';
import { iso } from '../../lib/time.ts';

export const KINDS = [
  'care.invite',
  'care.accepted',
  'care.message',
  'care.review',
  'consult.update',
  'report.ready',
  'screening.result',
  'vitals.alert',
  'account.security',
  'account.verification',
] as const;
export type NotificationKind = (typeof KINDS)[number];

export const PHONE_TEXT: Readonly<Record<NotificationKind, string>> = {
  'care.invite': 'A doctor has sent you a connection request.',
  'care.accepted': 'Your care connection is now active.',
  'care.message': 'You have a new secure message.',
  'care.review': 'Your care team reviewed something in your record.',
  'consult.update': 'There is an update on your consultation.',
  'report.ready': 'A report has been shared with you.',
  'screening.result': 'Your screening result is ready.',
  'vitals.alert': 'A reading you logged needs your attention.',
  'account.security': 'There was a security update on your account.',
  'account.verification': 'There is an update on your account verification.',
};

type Channels = Record<'email' | 'phone', boolean>;
export type Preferences = Record<NotificationKind, Channels>;

export interface NotifyOptions {
  link?: string | null;
  severity?: 'info' | 'warning' | 'critical';
  /** Force the e-mail copy on or off regardless of preferences. */
  email?: boolean;
  emailCta?: string;
}

export function isKind(value: unknown): value is NotificationKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}


function defaults(kind: NotificationKind): Channels {
  // E-mail is on by default except for chat messages (frequent); texts are opt-in except security alerts.
  return { email: kind !== 'care.message', phone: kind === 'account.security' };
}


export async function preferences(db: Database, userId: string): Promise<Preferences> {
  const [row] = await db
    .select({ prefsJson: notificationPreferences.prefsJson })
    .from(notificationPreferences)
    .where(eq(notificationPreferences.userId, userId));
  const stored = parseJson<Record<string, Partial<Channels> | undefined>>(row?.prefsJson, {});
  const out = {} as Preferences;
  for (const kind of KINDS) {
    const base = defaults(kind);
    const saved = stored[kind] ?? {};
    out[kind] = {
      email: typeof saved.email === 'boolean' ? saved.email : base.email,
      phone: typeof saved.phone === 'boolean' ? saved.phone : base.phone,
    };
  }
  return out;
}


export async function updatePreferences(
  session: Session,
  userId: string,
  patch: unknown,
): Promise<Preferences> {
  const current = await preferences(session.db, userId);
  if (patch !== null && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const [kind, value] of Object.entries(patch)) {
      if (!isKind(kind) || value === null || typeof value !== 'object') {
        continue;
      }
      for (const channel of ['email', 'phone'] as const) {
        if (channel in value) {
          current[kind][channel] = Boolean((value as Record<string, unknown>)[channel]);
        }
      }
    }
  }
  await session.db
    .insert(notificationPreferences)
    .values({ userId, prefsJson: JSON.stringify(current) })
    .onConflictDoUpdate({
      target: notificationPreferences.userId,
      set: { prefsJson: JSON.stringify(current), updatedAt: new Date() },
    });
  return current;
}


export function serializeNotification(n: Notification) {
  return {
    id: n.id,
    kind: n.kind,
    severity: n.severity,
    title: n.title,
    body: n.body,
    link: n.link,
    read_at: iso(n.readAt),
    created_at: iso(n.createdAt),
  };
}


export async function notify(
  ctx: AppContext,
  session: Session,
  userId: string,
  kind: NotificationKind,
  title: string,
  body: string | null = null,
  options: NotifyOptions = {},
): Promise<void> {
  const [user] = await session.db
    .select({
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      phone: users.phone,
      phoneVerifiedAt: users.phoneVerifiedAt,
    })
    .from(users)
    .where(eq(users.id, userId));
  const prefs = await preferences(session.db, userId);
  const wantsEmail = options.email ?? prefs[kind].email;
  const emailing = Boolean(wantsEmail && user?.emailVerifiedAt);
  const link = options.link ?? null;

  await session.db.insert(notifications).values({
    userId,
    kind,
    severity: options.severity ?? 'info',
    title: title.slice(0, 200),
    body,
    link,
    emailedAt: emailing ? new Date() : null,
  });

  if (emailing && user) {
    const url = ctx.mailer.link(link ?? '/account');
    await ctx.mailer.queue(session, {
      to: user.email,
      subject: title,
      text: `${title}\n\n${body ?? ''}\n\n${url}`,
      html: ctx.mailer.html(title, [body ?? ''], { label: options.emailCta ?? 'Open MIPAAS', url }),
      kind,
      userId,
    });
  }

  if (user?.phone && user.phoneVerifiedAt && prefs[kind].phone && ctx.phone.canSendUpdates()) {
    session.afterCommit(() => ctx.queue.enqueue('phone.notify', { userId, kind, link: link ?? '/account' }));
  }
}


/** Deliver a queued text update (the `phone.notify` job). */
export async function sendPhoneUpdate(
  ctx: AppContext,
  userId: string,
  kind: string,
  link: string,
): Promise<void> {
  if (!isKind(kind)) {
    return;
  }
  const [user] = await ctx.database.db
    .select({ phone: users.phone, phoneVerifiedAt: users.phoneVerifiedAt })
    .from(users)
    .where(eq(users.id, userId));
  if (!user?.phone || !user.phoneVerifiedAt) {
    return;
  }
  await ctx.phone.sendText(user.phone, `MIPAAS: ${PHONE_TEXT[kind]} Open ${ctx.mailer.link(link)}`);
}


export async function unreadCount(db: Database, userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));
  return row?.n ?? 0;
}


export async function listFor(
  db: Database,
  userId: string,
  options: { unreadOnly?: boolean; limit?: number } = {},
): Promise<Notification[]> {
  return db
    .select()
    .from(notifications)
    .where(
      and(eq(notifications.userId, userId), options.unreadOnly ? isNull(notifications.readAt) : undefined),
    )
    .orderBy(desc(notifications.createdAt))
    .limit(clamp(options.limit ?? 50, 1, 200));
}


export async function markRead(db: Database, userId: string, notificationId?: string): Promise<number> {
  const updated = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
        notificationId ? eq(notifications.id, notificationId) : undefined,
      ),
    )
    .returning({ id: notifications.id });
  return updated.length;
}
