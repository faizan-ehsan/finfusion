import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DB, type CardDb } from '../db/db.module.js';
import { cardVault } from '../db/schema.js';
import { loadCardEnv } from '../config/env.js';
import {
  generateCvv,
  generateNetworkToken,
  generatePan,
  hashPin,
  keyFromHex,
  open,
  PLAINTEXT_CVV,
  PLAINTEXT_PAN,
  sealUnlike,
  verifyPin,
} from './crypto.js';

export interface IssuedSecrets {
  pan: string;
  cvv: string;
  networkToken: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/**
 * The only code in the service that ever holds a PAN or a CVV in the clear.
 *
 * ## Why this is a module boundary and not a helper
 *
 * P05 §Security asks for "PCI-style vault isolation". In a real deployment that
 * means a separate process in a separate network segment; here it means
 * something weaker but still real — exactly one file may decrypt, it returns
 * plaintext only from methods whose names say so, and nothing it returns is ever
 * logged or put on an event.
 *
 * The weaker property is worth stating plainly rather than implying the stronger
 * one. A reviewer who reads "vault isolation" and finds a shared database with
 * an encrypted column should not have to discover the difference themselves.
 * ADR-012 sets out what this does and does not buy.
 *
 * ## The plaintext never leaves except through `reveal`
 *
 * `issue` returns the secrets **once**, to its caller, so the card can be shown
 * to the user at creation. Everything afterwards reads `last4` from the `cards`
 * table. If a second reader of plaintext ever appears, it belongs here, with a
 * reason, and not as a second decrypt somewhere convenient.
 */
@Injectable()
export class VaultService {
  // No logger, and that is not an oversight. Nothing in this class has anything
  // safe to say: every code path here is holding a PAN or a CVV, and the only
  // record worth keeping — that a reveal happened — belongs in `card_events`,
  // where it is queryable and append-only, rather than in a log line.
  private readonly env = loadCardEnv();
  private readonly key = keyFromHex(this.env.CARD_VAULT_KEY);

  constructor(@Inject(DB) private readonly handle: CardDb) {}

  private get db() {
    return this.handle.db;
  }

  /**
   * Mints a card's secrets. Returns them to the caller and stores only
   * ciphertext.
   *
   * The expiry is three years out, on the last day of the month, because that is
   * what a card expiry means — a card valid "until 03/29" works through the
   * whole of March.
   */
  mint(scheme: 'visa' | 'mastercard'): IssuedSecrets {
    const pan = generatePan(scheme);
    const cvv = generateCvv();
    const now = new Date();
    const expYear = now.getUTCFullYear() + 3;
    const expMonth = now.getUTCMonth() + 1;

    return {
      pan,
      cvv,
      networkToken: generateNetworkToken(),
      last4: pan.slice(-4),
      expMonth,
      expYear,
    };
  }

  /** Writes the ciphertext. Called inside the card-creation transaction. */
  async store(
    tx: { insert: CardDb['db']['insert'] },
    cardId: string,
    secrets: Pick<IssuedSecrets, 'pan' | 'cvv'>,
  ): Promise<void> {
    // sealUnlike, not seal: a 3-digit CVV's ciphertext is 4 base64 characters
    // and is all digits about once in 1,677 cards, which the table's plaintext
    // guard rightly refuses. See sealUnlike in crypto.ts.
    const panSealed = sealUnlike(secrets.pan, this.key, PLAINTEXT_PAN);
    const cvvSealed = sealUnlike(secrets.cvv, this.key, PLAINTEXT_CVV);

    await tx.insert(cardVault).values({
      cardId,
      encPan: panSealed.ciphertext,
      panIv: panSealed.iv,
      panTag: panSealed.tag,
      encCvv: cvvSealed.ciphertext,
      cvvIv: cvvSealed.iv,
      cvvTag: cvvSealed.tag,
      keyVersion: 1,
    });
  }

  /**
   * Decrypts. The **only** read path for plaintext, and callers must already
   * have checked ownership and step-up — this method deliberately does not, so
   * that the authorization decision lives at the route where it can be seen,
   * rather than buried where a future caller might assume it happened.
   *
   * Nothing here is logged. Not the PAN, not the last four, not the card id
   * alongside a success message that would let a log reader reconstruct who
   * revealed what and when beyond what the audit trail already records
   * deliberately.
   */
  async reveal(cardId: string): Promise<{ pan: string; cvv: string }> {
    const [row] = await this.db.select().from(cardVault).where(eq(cardVault.cardId, cardId)).limit(1);
    if (!row) throw new NotFoundException('Card not found');

    return {
      pan: open({ ciphertext: row.encPan, iv: row.panIv, tag: row.panTag }, this.key),
      cvv: open({ ciphertext: row.encCvv, iv: row.cvvIv, tag: row.cvvTag }, this.key),
    };
  }

  hashPin(pin: string): string {
    return hashPin(pin);
  }

  verifyPin(pin: string, stored: string): boolean {
    return verifyPin(pin, stored);
  }
}
