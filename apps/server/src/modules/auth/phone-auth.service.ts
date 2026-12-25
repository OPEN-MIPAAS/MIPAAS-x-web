/**
 * Phone numbers: verification with a one-time code, and sign-in with a code for patients.
 *
 * In console mode this API generates the code, stores only an HMAC-style digest bound to the user
 * and number, allows five attempts, and logs the code (development only). With Twilio, Verify
 * generates and checks the code. One verified number belongs to at most one account, otherwise a
 * code could sign in to the wrong person; clinicians keep password sign-in.
 */
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import { authTokens, users, type User } from '../../db/schema/index.ts';
import { newToken, numericCode, safeEqual, sha256Hex } from '../../lib/crypto/tokens.ts';
import { AppError } from '../../lib/errors.ts';
import { parseJson } from '../../lib/json.ts';
import { roleOf } from '../rbac/rbac.ts';
import { maskPhone, normalizePhone } from '../messaging/phone.service.ts';
import { invalidateTokens, TTL, type TokenPurpose } from './tokens.service.ts';

const MAX_ATTEMPTS = 5;

interface CodeMeta {
  phone?: string;
  code?: string;
  attempts?: number;
}

function codeDigest(userId: string, phone: string, code: string): string {
  return sha256Hex(`${userId}:${phone}:${code}`);
}


function requireMessaging(ctx: AppContext): void {
  if (!ctx.phone.enabled()) {
    throw new AppError("Phone codes aren't available right now.", 503, 'messaging_unavailable');
  }
}


async function sendCode(
  ctx: AppContext,
  db: Database,
  user: User,
  phone: string,
  purpose: TokenPurpose,
): Promise<void> {
  requireMessaging(ctx);
  if (!ctx.phone.usesLocalCodes()) {
    await ctx.phone.startVerification(phone);
    return;
  }
  const code = numericCode(6);
  await invalidateTokens(db, user.id, purpose);
  await db.insert(authTokens).values({
    userId: user.id,
    purpose,
    tokenHash: sha256Hex(newToken(24)),
    expiresAt: new Date(Date.now() + TTL.phone_code),
    metaJson: JSON.stringify({ phone, code: codeDigest(user.id, phone, code), attempts: 0 }),
  });
  // Development only: the code never leaves this machine.
  ctx.log.info({ channel: ctx.phone.channel, to: maskPhone(phone), code, purpose }, 'phone_otp_console');
}


/** True when `code` is the live code for `phone`. Wrong codes use up attempts and never throw. */
async function checkCode(
  ctx: AppContext,
  db: Database,
  user: User,
  phone: string,
  purpose: TokenPurpose,
  rawCode: string,
): Promise<boolean> {
  const code = rawCode.replace(/\D/gu, '');
  if (code.length < 4 || code.length > 10) {
    return false;
  }
  if (!ctx.phone.usesLocalCodes()) {
    return ctx.phone.checkVerification(phone, code);
  }
  const [row] = await db
    .select()
    .from(authTokens)
    .where(and(eq(authTokens.userId, user.id), eq(authTokens.purpose, purpose), isNull(authTokens.usedAt)))
    .orderBy(desc(authTokens.createdAt))
    .limit(1);
  if (!row || row.expiresAt.getTime() <= Date.now()) {
    return false;
  }
  const meta = parseJson<CodeMeta>(row.metaJson, {});
  if (meta.phone !== phone) {
    return false;
  }
  const attempts = (meta.attempts ?? 0) + 1;
  if (attempts > MAX_ATTEMPTS) {
    await db.update(authTokens).set({ usedAt: new Date() }).where(eq(authTokens.id, row.id));
    return false;
  }
  const matched = safeEqual(meta.code ?? '', codeDigest(user.id, phone, code));
  await db
    .update(authTokens)
    .set({ metaJson: JSON.stringify({ ...meta, attempts }), ...(matched ? { usedAt: new Date() } : {}) })
    .where(eq(authTokens.id, row.id));
  return matched;
}


async function verifiedOwner(db: Database, phone: string): Promise<User | null> {
  const [row] = await db
    .select()
    .from(users)
    .where(and(eq(users.phone, phone), isNotNull(users.phoneVerifiedAt), eq(users.isActive, true)))
    .limit(1);
  return row ?? null;
}


/** Send a code to the number on the profile; returns the masked number for the UI. */
export async function startPhoneVerification(ctx: AppContext, db: Database, user: User): Promise<string> {
  requireMessaging(ctx);
  const phone = normalizePhone(user.phone);
  if (!phone) {
    throw new AppError(
      'Add your phone number with its country code, for example +91 98765 43210.',
      422,
      'invalid_phone',
    );
  }
  const owner = await verifiedOwner(db, phone);
  if (owner && owner.id !== user.id) {
    throw new AppError("That number can't be used. Please try another.", 409, 'phone_unavailable');
  }
  await sendCode(ctx, db, user, phone, 'phone_verify');
  return maskPhone(phone);
}


export async function confirmPhoneVerification(
  ctx: AppContext,
  db: Database,
  user: User,
  code: string,
): Promise<boolean> {
  const phone = normalizePhone(user.phone);
  if (!phone || !(await checkCode(ctx, db, user, phone, 'phone_verify', code))) {
    return false;
  }
  const owner = await verifiedOwner(db, phone);
  if (owner && owner.id !== user.id) {
    return false;
  }
  await db.update(users).set({ phone, phoneVerifiedAt: new Date() }).where(eq(users.id, user.id));
  return true;
}


/** Send a sign-in code to a verified patient number. Unknown numbers get the same answer (no probing). */
export async function startPhoneLogin(ctx: AppContext, db: Database, rawPhone: unknown): Promise<void> {
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    throw new AppError(
      'Enter your phone number with its country code, for example +91 98765 43210.',
      422,
      'invalid_phone',
    );
  }
  requireMessaging(ctx);
  const user = await verifiedOwner(db, phone);
  if (user && roleOf(user.role) === 'patient') {
    await sendCode(ctx, db, user, phone, 'phone_login');
  }
}


/** The patient who owns this verified number when the code is right, else null. */
export async function completePhoneLogin(
  ctx: AppContext,
  db: Database,
  rawPhone: unknown,
  code: string,
): Promise<User | null> {
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    return null;
  }
  const user = await verifiedOwner(db, phone);
  if (!user || roleOf(user.role) !== 'patient') {
    return null;
  }
  return (await checkCode(ctx, db, user, phone, 'phone_login', code)) ? user : null;
}
