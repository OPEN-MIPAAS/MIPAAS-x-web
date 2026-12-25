/**
 * Single-use, time-limited tokens (`auth_tokens`): e-mail verification links, password reset
 * links and MFA challenges. Only the SHA-256 of a token is stored; issuing a token invalidates the
 * earlier unused ones of the same purpose.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { authTokens, type AuthToken } from '../../db/schema/index.ts';
import { newToken, sha256Hex } from '../../lib/crypto/tokens.ts';

export type TokenPurpose = 'verify_email' | 'reset_password' | 'mfa' | 'phone_verify' | 'phone_login';

export const TTL = {
  verify_email: 24 * 3600_000,
  reset_password: 3600_000,
  mfa: 5 * 60_000,
  phone_code: 10 * 60_000,
} as const;

/** Mark every unused token of this purpose as used (they stop working). */
export async function invalidateTokens(db: Database, userId: string, purpose: TokenPurpose): Promise<void> {
  await db
    .update(authTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(authTokens.userId, userId), eq(authTokens.purpose, purpose), isNull(authTokens.usedAt)));
}


export async function issueToken(
  db: Database,
  userId: string,
  purpose: TokenPurpose,
  ttlMs: number,
  meta?: Record<string, unknown>,
): Promise<string> {
  await invalidateTokens(db, userId, purpose);
  const token = newToken();
  await db.insert(authTokens).values({
    userId,
    purpose,
    tokenHash: sha256Hex(token),
    expiresAt: new Date(Date.now() + ttlMs),
    metaJson: meta ? JSON.stringify(meta) : null,
  });
  return token;
}


/** The live token row (unused, not expired) without consuming it, or null. */
export async function peekToken(
  db: Database,
  purpose: TokenPurpose,
  token: string,
): Promise<AuthToken | null> {
  if (!token) {
    return null;
  }
  const [row] = await db
    .select()
    .from(authTokens)
    .where(and(eq(authTokens.purpose, purpose), eq(authTokens.tokenHash, sha256Hex(token))));
  if (row?.usedAt !== null || row.expiresAt.getTime() <= Date.now()) {
    return null;
  }
  return row;
}


export async function markUsed(db: Database, tokenId: string): Promise<boolean> {
  // The usedAt IS NULL condition makes consumption atomic: two concurrent uses cannot both succeed.
  const updated = await db
    .update(authTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(authTokens.id, tokenId), isNull(authTokens.usedAt)))
    .returning({ id: authTokens.id });
  return updated.length === 1;
}


export async function consumeToken(
  db: Database,
  purpose: TokenPurpose,
  token: string,
): Promise<AuthToken | null> {
  const row = await peekToken(db, purpose, token);
  return row && (await markUsed(db, row.id)) ? row : null;
}
