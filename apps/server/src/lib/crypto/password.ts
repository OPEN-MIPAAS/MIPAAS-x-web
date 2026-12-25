/**
 * Password hashing compatible with the hashes already in `users.password_hash`.
 *
 * Accounts were created by Werkzeug's generate_password_hash, whose format is
 * `method$salt$hexdigest`:
 *   scrypt:N:r:p$salt$hex      hashlib.scrypt(password, salt, n=N, r=r, p=p), 64-byte key
 *   pbkdf2:sha256:iter$salt$hex  hashlib.pbkdf2_hmac('sha256', password, salt, iter)
 * The salt is used as its UTF-8 text, exactly as Werkzeug does.
 *
 * New hashes use scrypt N=2^15, r=8, p=3: one of the equivalent minimum settings in the OWASP
 * Password Storage Cheat Sheet ("N=2^15 (32 MiB), r=8 (1024 bytes), p=3"). It keeps memory per
 * hash at 32 MiB, and the format stays readable by Werkzeug, so the Python tools still verify it.
 * Older hashes are upgraded on the next successful sign-in, as that cheat sheet recommends.
 */
import { pbkdf2, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: string,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;
const pbkdf2Async = promisify(pbkdf2);

const SALT_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SALT_LENGTH = 16;
const KEY_LENGTH = 64;
export const CURRENT_SCRYPT = { N: 2 ** 15, r: 8, p: 3 } as const;
/** Longest password accepted, so a huge input cannot be used to burn CPU. */
export const MAX_PASSWORD_LENGTH = 1024;

interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

function salt(): string {
  let out = '';
  for (let i = 0; i < SALT_LENGTH; i += 1) {
    out += SALT_CHARS.charAt(randomInt(SALT_CHARS.length));
  }
  return out;
}


function scryptKey(password: string, saltText: string, params: ScryptParams): Promise<Buffer> {
  // 128·N·r bytes are needed for the work buffer; allow headroom for the parallel lanes.
  const maxmem = 128 * params.N * params.r * (params.p + 1);
  return scryptAsync(password, saltText, KEY_LENGTH, { ...params, maxmem });
}


export async function hashPassword(password: string): Promise<string> {
  const saltText = salt();
  const key = await scryptKey(password, saltText, CURRENT_SCRYPT);
  return `scrypt:${CURRENT_SCRYPT.N}:${CURRENT_SCRYPT.r}:${CURRENT_SCRYPT.p}$${saltText}$${key.toString('hex')}`;
}


function parseScrypt(method: string): ScryptParams | null {
  const [, ...args] = method.split(':');
  if (args.length === 0) {
    return { N: 2 ** 15, r: 8, p: 1 };
  }
  const [N, r, p] = args.map(Number);
  if (args.length !== 3 || !N || !r || !p || N > 2 ** 20 || r > 32 || p > 16) {
    return null;
  }
  return { N, r, p };
}


async function derive(method: string, saltText: string, password: string): Promise<Buffer | null> {
  if (method.startsWith('scrypt')) {
    const params = parseScrypt(method);
    return params ? scryptKey(password, saltText, params) : null;
  }
  if (method.startsWith('pbkdf2')) {
    const [, digest = 'sha256', iterations = '600000'] = method.split(':');
    const rounds = Number(iterations);
    if (!['sha1', 'sha256', 'sha512'].includes(digest) || !Number.isInteger(rounds) || rounds < 1) {
      return null;
    }
    const length = digest === 'sha512' ? 64 : digest === 'sha256' ? 32 : 20;
    return pbkdf2Async(password, saltText, rounds, length, digest);
  }
  return null;
}


/** Constant-time check of `password` against a stored Werkzeug-format hash. */
export async function verifyPassword(stored: string | null | undefined, password: string): Promise<boolean> {
  if (!stored || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  const parts = stored.split('$');
  if (parts.length !== 3) {
    return false;
  }
  const [method = '', saltText = '', expectedHex = ''] = parts;
  const derived = await derive(method, saltText, password);
  if (!derived) {
    return false;
  }
  const expected = Buffer.from(expectedHex, 'hex');
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}


/** True when the stored hash is weaker than the current setting and should be replaced at sign-in. */
export function needsRehash(stored: string | null | undefined): boolean {
  if (!stored) {
    return false;
  }
  const method = stored.split('$', 1)[0] ?? '';
  const params = method.startsWith('scrypt') ? parseScrypt(method) : null;
  if (!params) {
    return true;
  }
  const work = (x: ScryptParams): number => x.N * x.r * x.p;
  return work(params) < work(CURRENT_SCRYPT);
}


/** Spend the same effort as a real check, for accounts that do not exist (no timing oracle). */
let dummyHash: Promise<string> | undefined;

export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword('not-a-real-password');
  await verifyPassword(await dummyHash, password.slice(0, MAX_PASSWORD_LENGTH));
}
