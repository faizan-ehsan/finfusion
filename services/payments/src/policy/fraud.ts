import { Injectable } from '@nestjs/common';

/**
 * The fraud-scoring seam (M03 §6: "fraud scoring hook (interface) consumed later
 * by M12").
 *
 * ## Why this exists now, doing nothing
 *
 * M12 builds the actual model. The reason to define the interface three phases
 * early is that *where* a score is consulted is a design decision, and it is
 * much cheaper to make it once, now, than to retrofit it into five call sites
 * later — by which time each will have grown its own idea of what "risky" means.
 *
 * The default implementation allows everything, so behaviour today is exactly
 * what it was before this file existed. What it buys is that M12 replaces one
 * provider rather than editing the send path, the bank-transfer path, the link
 * path and the scheduler.
 *
 * ## Why three outcomes and not a boolean
 *
 * `review` is the one that earns its place. A model confident enough to block is
 * rare; a model that is merely *suspicious* is common, and the useful response
 * to suspicion is friction rather than refusal — make the user re-authenticate
 * and let a legitimate payment through. A boolean forces every uncertain case
 * into either "let it happen" or "tell a real customer they are a criminal".
 *
 * ## Why the score never reaches the user
 *
 * A refusal explains itself in terms the person can act on ("please confirm it
 * is you"), never "your risk score is 0.82". A score handed to the client is a
 * free oracle: anyone can binary-search their way to the threshold and calibrate
 * an attack against it.
 */
export interface FraudSignal {
  senderId: string;
  recipientId: string;
  asset: string;
  amountMinor: bigint;
  /** Mid-rate USD cents, already computed for limit checks — never recompute. */
  usdMinor: bigint;
  /** How the sender identified the recipient: tag, email, phone, qr, link… */
  channel: string;
  /** True when the sender has never paid this recipient before. */
  firstTimeRecipient: boolean;
  /** Sends by this user in the last rolling hour, already counted upstream. */
  sendsThisHour: number;
  /** What kind of movement this is: p2p, scheduled, link, bank… */
  kind: string;
}

export type FraudAction =
  /** Nothing unusual. Proceed under the ordinary rules. */
  | 'allow'
  /** Suspicious. Force step-up even if the amount would not have needed it. */
  | 'review'
  /** Confident enough to refuse outright. */
  | 'block';

export interface FraudAssessment {
  action: FraudAction;
  /** 0–1. Internal only: logged and counted, never returned to a caller. */
  score: number;
  /** Machine-readable, bounded set — safe as a metric label. */
  reasons: string[];
}

/**
 * Implemented by M12. Deliberately async and deliberately allowed to throw:
 * a real scorer is a network call to a model service, and the caller decides
 * what an unavailable scorer means.
 */
export abstract class FraudScorer {
  abstract score(signal: FraudSignal): Promise<FraudAssessment>;
}

export const ALLOW: FraudAssessment = { action: 'allow', score: 0, reasons: [] };

/**
 * The default until M12 lands: allows everything.
 *
 * Not a stub to be deleted — it is the correct implementation for a system with
 * no model, and it keeps the seam exercised by every test that runs today. A
 * seam that is never called until the day it is implemented is a seam that has
 * never been tested.
 */
@Injectable()
export class NoopFraudScorer extends FraudScorer {
  async score(_signal: FraudSignal): Promise<FraudAssessment> {
    return ALLOW;
  }
}
