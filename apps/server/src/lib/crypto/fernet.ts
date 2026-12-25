/**
 * Fernet (https://github.com/fernet/spec/blob/master/Spec.md), version 0x80.
 *
 * Two-step verification secrets were encrypted by Python's cryptography.fernet, so this module
 * reads and writes the same tokens:
 *   key   = base64url(signing key [16 bytes] || encryption key [16 bytes])
 *   token = base64url(0x80 || timestamp [u64 BE] || IV [16] || AES-128-CBC ciphertext || HMAC-SHA256 [32])
 * The HMAC covers everything before it and is compared in constant time before decrypting.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const VERSION = 0x80;
const HEADER = 1 + 8 + 16;
const MAC = 32;

export class InvalidFernetToken extends Error {
  constructor() {
    super('Invalid Fernet token');
    this.name = 'InvalidFernetToken';
  }
}

interface FernetKey {
  signing: Buffer;
  encryption: Buffer;
}

export function parseFernetKey(key: string): FernetKey {
  const raw = Buffer.from(key, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== key.replace(/=+$/u, '')) {
    throw new Error('A Fernet key is 32 bytes encoded as URL-safe base64.');
  }
  return { signing: raw.subarray(0, 16), encryption: raw.subarray(16) };
}


/** URL-safe base64 with padding, the form Python's Fernet emits. */
function encode(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_');
}


export function fernetEncrypt(
  key: string,
  plaintext: string,
  options: { iv?: Buffer; timeSeconds?: number } = {},
): string {
  const { signing, encryption } = parseFernetKey(key);
  const iv = options.iv ?? randomBytes(16);
  const header = Buffer.alloc(HEADER);
  header.writeUInt8(VERSION, 0);
  header.writeBigUInt64BE(BigInt(options.timeSeconds ?? Math.floor(Date.now() / 1000)), 1);
  iv.copy(header, 9);
  const cipher = createCipheriv('aes-128-cbc', encryption, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const body = Buffer.concat([header, ciphertext]);
  const mac = createHmac('sha256', signing).update(body).digest();
  return encode(Buffer.concat([body, mac]));
}


export function fernetDecrypt(key: string, token: string): string {
  const { signing, encryption } = parseFernetKey(key);
  const raw = Buffer.from(token, 'base64url');
  if (raw.length < HEADER + 16 + MAC || raw[0] !== VERSION || (raw.length - HEADER - MAC) % 16 !== 0) {
    throw new InvalidFernetToken();
  }
  const body = raw.subarray(0, raw.length - MAC);
  const expected = createHmac('sha256', signing).update(body).digest();
  if (!timingSafeEqual(expected, raw.subarray(raw.length - MAC))) {
    throw new InvalidFernetToken();
  }
  try {
    const decipher = createDecipheriv('aes-128-cbc', encryption, body.subarray(9, HEADER));
    return Buffer.concat([decipher.update(body.subarray(HEADER)), decipher.final()]).toString('utf8');
  } catch {
    throw new InvalidFernetToken();
  }
}
