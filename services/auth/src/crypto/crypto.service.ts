import { Injectable } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { loadAuthEnv } from '../config/env.js';

/**
 * Field-level cryptography:
 *  - AES-256-GCM encrypt/decrypt for PII & secrets at rest (TOTP secret, etc.)
 *  - HMAC-SHA256 for deterministic, indexable hashing of high-entropy tokens
 *    (refresh tokens) and low-entropy OTP codes (paired with expiry + attempt caps).
 */
@Injectable()
export class CryptoService {
  private readonly key: Buffer;

  constructor() {
    const { FIELD_ENCRYPTION_KEY } = loadAuthEnv();
    this.key = Buffer.from(FIELD_ENCRYPTION_KEY, 'base64');
    if (this.key.length !== 32) {
      throw new Error('FIELD_ENCRYPTION_KEY must be 32 bytes (base64-encoded).');
    }
  }

  /** Encrypt to base64(iv[12] | tag[16] | ciphertext). */
  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ct]).toString('base64');
  }

  decrypt(payload: string): string {
    const buf = Buffer.from(payload, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  }

  /** Deterministic keyed hash for token/OTP lookup (hex). */
  hmac(value: string): string {
    return createHmac('sha256', this.key).update(value).digest('hex');
  }

  /** Constant-time comparison of two hex hashes. */
  hmacEquals(a: string, b: string): boolean {
    const ba = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    return ba.length === bb.length && timingSafeEqual(ba, bb);
  }

  /** URL-safe random token (default 32 bytes). */
  randomToken(bytes = 32): string {
    return randomBytes(bytes).toString('base64url');
  }

  /** Random numeric OTP code of the given length. */
  randomOtp(length = 6): string {
    const max = 10 ** length;
    const n = randomBytes(4).readUInt32BE(0) % max;
    return n.toString().padStart(length, '0');
  }
}
