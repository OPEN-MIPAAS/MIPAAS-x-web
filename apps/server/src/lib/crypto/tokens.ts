/**
 * Random tokens and digests (node:crypto, a CSPRNG).
 *
 * Session and single-use tokens carry 256 bits of entropy, well above the 64-bit minimum in the
 * OWASP Session Management Cheat Sheet; only their SHA-256 digest is stored, so a database copy
 * cannot be replayed as a live session.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Letters and digits without look-alikes (no 0/O, 1/I/L). */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}


export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}


export function shortCode(length = 6, prefix = ''): string {
  let code = prefix;
  for (let i = 0; i < length; i += 1) {
    code += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
  }
  return code;
}


export function numericCode(digits = 6): string {
  return String(randomInt(10 ** digits)).padStart(digits, '0');
}


/** Constant-time string comparison (false for different lengths without leaking where they differ). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}
