import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { recoveryCodes } from '../db/schema.js';
import { CryptoService } from '../crypto/crypto.service.js';

/** How many one-time codes an enrolment gets. */
export const RECOVERY_CODE_COUNT = 10;

/**
 * Crockford base32 without the look-alikes (0/O, 1/I/L, U): a code is read off
 * paper and typed by a person who has just lost their phone.
 */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

/** `ABCD-EFGH`: 8 symbols from 30 — about 39 bits, single use, behind the login lockout. */
export function newRecoveryCode(): string {
  const bytes = randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** What a person types, made comparable: case, spaces and the dash do not matter. */
export function normalizeRecoveryCode(input: string): string {
  const s = input.toUpperCase().replace(/[\s-]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

/**
 * Two-factor recovery codes (M01 §2 "recovery codes screen (download/print)").
 *
 * Made when TOTP is switched on, shown exactly once, stored as keyed hashes, and
 * each good for one sign-in or step-up. Making a new set throws the old set away.
 */
@Injectable()
export class RecoveryCodeService {
  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly crypto: CryptoService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** A fresh set; the previous one stops working. Returns the codes in the clear, once. */
  async generate(userId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    await this.db.transaction(async (tx) => {
      await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
      await tx
        .insert(recoveryCodes)
        .values(codes.map((c) => ({ userId, codeHash: this.crypto.hmac(c) })));
    });
    return codes;
  }

  /** Spend a code. True only the first time a valid code of this account is presented. */
  async consume(userId: string, input: string): Promise<boolean> {
    const hash = this.crypto.hmac(normalizeRecoveryCode(input));
    const spent = await this.db
      .update(recoveryCodes)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(recoveryCodes.userId, userId),
          eq(recoveryCodes.codeHash, hash),
          isNull(recoveryCodes.usedAt),
        ),
      )
      .returning({ id: recoveryCodes.id });
    return spent.length === 1;
  }

  async remaining(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(recoveryCodes)
      .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));
    return Number(row?.n ?? 0);
  }

  async clear(userId: string): Promise<void> {
    await this.db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
  }
}
