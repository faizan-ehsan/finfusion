import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { loadKycEnv } from '../config/env.js';

/**
 * What OCR read off a document — the person's name, document number and date
 * of birth (M01 §1: "PII field-level AES-256-GCM (CNIC, DOB, doc numbers)").
 *
 * Before the Phase 0–7 audit these sat in `kyc_documents.extracted` as plain
 * JSON. They are now stored as `{ v: 1, enc }`: AES-256-GCM over the JSON,
 * base64 of iv(12) | tag(16) | ciphertext — the same layout as the auth
 * service's field encryption, under the same key. Only `qualityOk`, which is
 * not personal, stays readable in its own column.
 */
export interface SealedPii {
  v: 1;
  enc: string;
}

export function isSealed(value: unknown): value is SealedPii {
  return typeof value === 'object' && value !== null && (value as SealedPii).v === 1 && typeof (value as SealedPii).enc === 'string';
}

@Injectable()
export class PiiCipher {
  private readonly key: Buffer;

  constructor() {
    this.key = Buffer.from(loadKycEnv().FIELD_ENCRYPTION_KEY, 'base64');
    if (this.key.length !== 32) throw new Error('FIELD_ENCRYPTION_KEY must be 32 bytes (base64-encoded).');
  }

  seal(value: Record<string, unknown>): SealedPii {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return { v: 1, enc: Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64') };
  }

  /** Opens a sealed value; a legacy plain object (written before encryption) is returned as it is. */
  open<T extends Record<string, unknown>>(value: unknown): T | null {
    if (value === null || value === undefined) return null;
    if (!isSealed(value)) return value as T;
    const buf = Buffer.from(value.enc, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')) as T;
  }
}
