import { Injectable } from '@nestjs/common';
import { loadMerchantEnv } from '../config/env.js';

/** T+2 (ADR-014 §1). */
export const SETTLEMENT_DAYS = 2;
/** The rolling reserve is held 90 days per payment (ADR-014 §1). */
export const RESERVE_HOLD_DAYS = 90;

/**
 * The one place `MERCHANT_SANDBOX_DAY_SECONDS` is read (ADR-014 §6).
 *
 * A settlement "day" is 60 seconds in the sandbox and 86 400 in production, so
 * T+2 is two minutes and the reserve an hour and a half — the demo can show a
 * payment settle and its reserve release in one sitting. Every date the service
 * computes goes through here, and the portal shows `dayLengthSeconds` next to
 * those dates so "T+2" is never claimed for money that moved in two minutes
 * without saying so.
 */
@Injectable()
export class SandboxClock {
  readonly dayLengthSeconds = loadMerchantEnv().MERCHANT_SANDBOX_DAY_SECONDS;

  /** `from` plus `n` settlement days. */
  addDays(from: Date, n: number): Date {
    return new Date(from.getTime() + n * this.dayLengthSeconds * 1000);
  }

  settleAfter(from: Date): Date {
    return this.addDays(from, SETTLEMENT_DAYS);
  }

  reserveReleaseAfter(from: Date): Date {
    return this.addDays(from, RESERVE_HOLD_DAYS);
  }

  /** True when a day is shorter than a real one, which the portal says out loud. */
  get accelerated(): boolean {
    return this.dayLengthSeconds !== 86_400;
  }
}
