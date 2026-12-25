/**
 * Time-based one-time passwords: RFC 6238 (TOTP) over RFC 4226 (HOTP), HMAC-SHA1, 6 digits,
 * 30-second steps, the parameters authenticator apps use. Secrets are RFC 4648 base32.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32.charAt((value << (5 - bits)) & 31);
  }
  return out;
}


export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/u, '').replace(/\s/gu, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) {
      throw new Error('Invalid base32 secret');
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}


/** A new 160-bit secret, as base32 without padding (32 characters). */
export function totpSecret(): string {
  return base32Encode(randomBytes(20));
}


/** HOTP value for `counter` (RFC 4226 section 5.3, dynamic truncation). */
export function hotp(key: Buffer, counter: number, digits = 6, algorithm = 'sha1'): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(algorithm, key).update(message).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}


export function totpCode(secret: string, atMs = Date.now(), step = 30, digits = 6): string {
  return hotp(base32Decode(secret), Math.floor(atMs / 1000 / step), digits);
}


/** Constant-time check against the current step and `window` steps either side. */
export function totpVerify(secret: string, code: string, window = 1, step = 30): boolean {
  const candidate = code.replace(/\s/gu, '');
  if (!/^\d{6}$/u.test(candidate)) {
    return false;
  }
  let key: Buffer;
  try {
    key = base32Decode(secret);
  } catch {
    return false;
  }
  const counter = Math.floor(Date.now() / 1000 / step);
  let matched = false;
  for (let offset = -window; offset <= window; offset += 1) {
    const expected = Buffer.from(hotp(key, counter + offset));
    matched = timingSafeEqual(expected, Buffer.from(candidate)) || matched;
  }
  return matched;
}


export function otpauthUri(secret: string, account: string, issuer = 'MIPAAS'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${query.toString()}`;
}
