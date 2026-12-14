// Password-based encryption for the password vault and for exports: a key derived with
// scrypt from the password, then AES-256-GCM, which also detects a wrong password or a
// tampered file. Only node:crypto, no extra dependencies.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';

export interface Kdf {
  name: 'scrypt';
  N: number;
  r: number;
  p: number;
  /** base64 */
  salt: string;
}

export interface Sealed {
  v: 1;
  kdf: Kdf;
  /** base64 */
  iv: string;
  tag: string;
  data: string;
}

/** About 0.3 s and 128 MiB per attempt: slow for guessing, fine for a person. */
export const STRONG = { N: 2 ** 17, r: 8, p: 1 };

export class WrongPassword extends Error {
  constructor(message = 'Wrong password') {
    super(message);
  }
}

export function newKdf(params: Omit<Kdf, 'name' | 'salt'> = STRONG): Kdf {
  return { name: 'scrypt', ...params, salt: randomBytes(16).toString('base64') };
}

export function deriveKey(password: string, kdf: Kdf): Promise<Buffer> {
  checkKdf(kdf);
  return new Promise((resolve, reject) =>
    scrypt(
      password.normalize('NFC'),
      Buffer.from(kdf.salt, 'base64'),
      32,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    ),
  );
}

export function sealWithKey(key: Buffer, kdf: Kdf, plaintext: string): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    v: 1,
    kdf,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function openWithKey(key: Buffer, sealed: Sealed): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new WrongPassword();
  }
}

export async function seal(password: string, plaintext: string, kdf = newKdf()): Promise<Sealed> {
  return sealWithKey(await deriveKey(password, kdf), kdf, plaintext);
}

export async function open(password: string, sealed: Sealed): Promise<string> {
  checkSealed(sealed);
  return openWithKey(await deriveKey(password, sealed.kdf), sealed);
}

/** Files can come from anywhere: refuse settings that would take minutes or gigabytes. */
function checkKdf(kdf: Kdf): void {
  const ok =
    kdf?.name === 'scrypt' &&
    Number.isInteger(kdf.N) &&
    kdf.N >= 2 ** 10 &&
    kdf.N <= 2 ** 20 &&
    (kdf.N & (kdf.N - 1)) === 0 &&
    Number.isInteger(kdf.r) &&
    kdf.r >= 1 &&
    kdf.r <= 16 &&
    Number.isInteger(kdf.p) &&
    kdf.p >= 1 &&
    kdf.p <= 4 &&
    typeof kdf.salt === 'string';
  if (!ok) throw new Error('Unsupported encryption settings in this file');
}

export function checkSealed(s: Sealed): void {
  if (
    s?.v !== 1 ||
    typeof s.iv !== 'string' ||
    typeof s.tag !== 'string' ||
    typeof s.data !== 'string'
  ) {
    throw new Error('This encrypted data is damaged or from a newer version');
  }
  checkKdf(s.kdf);
}
