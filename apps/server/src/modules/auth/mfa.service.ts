/**
 * Two-step verification: TOTP (RFC 6238) with single-use recovery codes.
 *
 * The TOTP secret is stored Fernet-encrypted with MFA_ENCRYPTION_KEY (or, in development only, a
 * key derived from SECRET_KEY, exactly as the Python API derived it, so existing secrets decrypt).
 * Recovery codes are stored as SHA-256 digests and consumed atomically.
 */
import { createHash } from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import { mfaRecoveryCodes, users, type User } from '../../db/schema/index.ts';
import { fernetDecrypt, fernetEncrypt } from '../../lib/crypto/fernet.ts';
import { sha256Hex, shortCode } from '../../lib/crypto/tokens.ts';
import { otpauthUri, totpSecret, totpVerify } from '../../lib/crypto/totp.ts';
import { AppError } from '../../lib/errors.ts';
import { parseJson } from '../../lib/json.ts';
import { verifyPassword } from '../../lib/crypto/password.ts';
import { notify } from '../notifications/notify.service.ts';
import { issueToken, markUsed, peekToken, TTL } from './tokens.service.ts';
import { findUser } from './users.ts';

const RECOVERY_CODES = 8;

/** The Fernet key for MFA secrets. */
export function mfaKey(ctx: AppContext): string {
  if (ctx.config.MFA_ENCRYPTION_KEY) {
    return ctx.config.MFA_ENCRYPTION_KEY;
  }
  const digest = createHash('sha256').update(`mfa:${ctx.config.SECRET_KEY}`, 'utf8').digest();
  return digest.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_');
}


function totpOk(ctx: AppContext, user: User, code: string): boolean {
  if (!user.mfaSecretEnc) {
    return false;
  }
  try {
    return totpVerify(fernetDecrypt(mfaKey(ctx), user.mfaSecretEnc), code);
  } catch {
    return false;
  }
}


async function recoveryOk(db: Database, userId: string, code: string): Promise<boolean> {
  const cleaned = code.trim().toUpperCase().replaceAll('-', '');
  if (cleaned.length < 8) {
    return false;
  }
  const used = await db
    .update(mfaRecoveryCodes)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(mfaRecoveryCodes.userId, userId),
        eq(mfaRecoveryCodes.codeHash, sha256Hex(cleaned)),
        isNull(mfaRecoveryCodes.usedAt),
      ),
    )
    .returning({ id: mfaRecoveryCodes.id });
  return used.length > 0;
}


/** A current authenticator code, or an unused recovery code (consumed). */
export async function mfaCheck(ctx: AppContext, db: Database, user: User, code: string): Promise<boolean> {
  return totpOk(ctx, user, code) || (await recoveryOk(db, user.id, code));
}


export async function beginSetup(
  ctx: AppContext,
  db: Database,
  user: User,
): Promise<{ secret: string; uri: string }> {
  const secret = totpSecret();
  await db
    .update(users)
    .set({ mfaSecretEnc: fernetEncrypt(mfaKey(ctx), secret) })
    .where(eq(users.id, user.id));
  return { secret, uri: otpauthUri(secret, user.email) };
}


async function newRecoveryCodes(db: Database, userId: string): Promise<string[]> {
  await db.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
  const codes: string[] = [];
  const rows: { userId: string; codeHash: string }[] = [];
  for (let i = 0; i < RECOVERY_CODES; i += 1) {
    const raw = shortCode(10);
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
    rows.push({ userId, codeHash: sha256Hex(raw) });
  }
  await db.insert(mfaRecoveryCodes).values(rows);
  return codes;
}


export async function enable(ctx: AppContext, session: Session, user: User, code: string): Promise<string[]> {
  if (!user.mfaSecretEnc) {
    throw new AppError('Start MFA setup first.', 400, 'mfa_not_setup');
  }
  if (!totpOk(ctx, user, code)) {
    throw new AppError("That code isn't right. Check your authenticator app.", 400, 'bad_code');
  }
  await session.db
    .update(users)
    .set({ isMfaEnabled: true, mfaEnabledAt: new Date() })
    .where(eq(users.id, user.id));
  const codes = await newRecoveryCodes(session.db, user.id);
  await notify(
    ctx,
    session,
    user.id,
    'account.security',
    'Two-step verification is on',
    'Sign-ins now need a code from your authenticator app.',
    {
      link: '/account',
    },
  );
  return codes;
}


export async function disable(
  ctx: AppContext,
  session: Session,
  user: User,
  password: string,
  code: string,
): Promise<void> {
  if (!(await verifyPassword(user.passwordHash, password))) {
    throw new AppError('Your password is incorrect.', 400, 'wrong_password');
  }
  if (!(await mfaCheck(ctx, session.db, user, code))) {
    throw new AppError("That code isn't right.", 400, 'bad_code');
  }
  await session.db
    .update(users)
    .set({ isMfaEnabled: false, mfaEnabledAt: null, mfaSecretEnc: null })
    .where(eq(users.id, user.id));
  await session.db.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, user.id));
  await notify(
    ctx,
    session,
    user.id,
    'account.security',
    'Two-step verification is off',
    "If you didn't turn it off, change your password now.",
    {
      link: '/account',
    },
  );
}


export async function regenerateCodes(
  ctx: AppContext,
  db: Database,
  user: User,
  code: string,
): Promise<string[]> {
  if (!user.isMfaEnabled || !totpOk(ctx, user, code)) {
    throw new AppError("That code isn't right.", 400, 'bad_code');
  }
  return newRecoveryCodes(db, user.id);
}


export async function recoveryCodesLeft(db: Database, userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(mfaRecoveryCodes)
    .where(and(eq(mfaRecoveryCodes.userId, userId), isNull(mfaRecoveryCodes.usedAt)));
  return row?.n ?? 0;
}


/** Password (or phone code) accepted but MFA is on: a short-lived challenge token. */
export function challenge(
  db: Database,
  user: User,
  options: { remember: boolean; client: string },
): Promise<string> {
  return issueToken(db, user.id, 'mfa', TTL.mfa, { remember: options.remember, client: options.client });
}


/** The user behind a live challenge; the challenge is not consumed (see completeChallenge). */
export async function challengeUser(
  db: Database,
  token: string,
): Promise<{ user: User; tokenId: string; meta: Record<string, unknown> } | null> {
  const row = await peekToken(db, 'mfa', token);
  if (!row) {
    return null;
  }
  const user = await findUser(db, row.userId);
  if (!user?.isActive) {
    return null;
  }
  return { user, tokenId: row.id, meta: parseJson<Record<string, unknown>>(row.metaJson, {}) };
}


export async function completeChallenge(db: Database, tokenId: string): Promise<boolean> {
  return markUsed(db, tokenId);
}
