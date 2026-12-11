import type { ActivityDirection, ActivityKind } from '../activity/activity.service.js';

/**
 * Categorisation v0 — rules, replaced by a model in M12.
 *
 * M04 §6 asks for a rule-based categoriser here with a **stable interface**, so
 * the M12 ML model is a swap rather than a rewrite. That sentence is the actual
 * deliverable of this file; the rules themselves are the easy part and will be
 * thrown away.
 *
 * ## Three decisions that make the interface survivable
 *
 * **`categorize` is `async` even though nothing here awaits.** A local rule table
 * is synchronous and a model behind an inference endpoint is not. Declaring it
 * synchronous now would mean every caller changes in M12 — which is precisely
 * the coupling "interface stable" is asking us to avoid. The cost today is one
 * `await`.
 *
 * **It takes one movement and returns one verdict, not a batch.** A batching
 * interface is easy to build from a single one and impossible to build back out
 * of; and the caller here is the outbox relay, which sees movements one at a
 * time regardless.
 *
 * **The verdict carries `confidence` and `reason`.** A model has both natively.
 * Rules have to be made to report them, and doing so now means screen 17's
 * "review these" prompt — everything below a threshold — works identically
 * before and after M12. `reason` is for the person debugging a wrong category
 * six months from now, who would otherwise have only a slug.
 */

/**
 * Every kind of movement the categoriser can be asked about.
 *
 * `ActivityKind` plus `savings`, and the difference is deliberate. The activity
 * feed unions eight tables and savings is not one of them — but this categoriser
 * consumes **events** (M04 §4: "consumes payment events"), and `savings.accrued`
 * is one of them. Restricting the type to the feed's eight would leave the
 * `savings` and `profit` categories seeded with no producer, which is exactly
 * the dead-entry problem the notification-template gate exists to catch.
 */
export type CategorizableKind = ActivityKind | 'savings';

/** What the categoriser is allowed to look at. */
export interface CategorySignal {
  kind: CategorizableKind;
  direction: ActivityDirection;
  /** Sub-kind from the feed: p2p, request, wire, electricity, prepaid… */
  subKind: string | null;
  /** The other party, as displayed. */
  counterparty: string | null;
  /** The user's own note, if they left one. */
  note: string | null;
  asset: string;
  amountMinor: bigint;
  occurredAt: Date;
}

export interface CategoryVerdict {
  /** A `categories.slug`. */
  category: string;
  /** 0..1. Below `REVIEW_THRESHOLD` the UI asks the user to confirm. */
  confidence: number;
  /** Why this category, in a sentence a human can check. */
  reason: string;
}

export interface Categorizer {
  categorize(signal: CategorySignal): Promise<CategoryVerdict>;
}

/**
 * Below this, screen 17 asks the user to confirm rather than asserting.
 *
 * 0.7 rather than 0.5: the cost of asking is one tap, and the cost of being
 * quietly wrong is a budget that does not match what somebody knows they spent
 * — which teaches them the whole feature is unreliable.
 */
export const REVIEW_THRESHOLD = 0.7;

/**
 * Bill categories map straight through, because they are *known*, not guessed.
 *
 * A bill carries the biller's own category from the directory. That is the one
 * place in this platform where the category is a fact rather than an inference,
 * so these are the only rules that return 1.0.
 */
const BILL_CATEGORY: Record<string, string> = {
  electricity: 'electricity',
  gas: 'gas',
  water: 'water',
  telecom: 'telecom',
  internet: 'internet',
  tv: 'tv',
  education: 'education',
  government: 'government',
  insurance: 'insurance',
};

/**
 * Words that identify a category in a note, and how much to trust each.
 *
 * Deliberately small. A long keyword list looks thorough and is the fastest way
 * to produce confident wrong answers — "gas" matching a note that says "gas
 * money for the trip" would file a lift share under utilities. Every entry here
 * is a word whose *only* common meaning in a payment note is the category, and
 * everything else is left to the structural rules above, which are honest about
 * being unsure.
 *
 * The whole table goes away in M12. It exists so v0 is not useless, not so v0
 * is good.
 */
const NOTE_HINTS: Array<{ label: string; pattern: RegExp; category: string; confidence: number }> =
  [
    { label: 'rent', pattern: /\b(rent|kiraya)\b/i, category: 'bills', confidence: 0.75 },
    {
      label: 'groceries',
      pattern: /\b(groceries|grocery|supermarket)\b/i,
      category: 'shopping',
      confidence: 0.75,
    },
    {
      label: 'school fees',
      pattern: /\b(school|college|university|tuition)\b/i,
      category: 'education',
      confidence: 0.72,
    },
    {
      label: 'charity',
      pattern: /\b(zakat|sadaqah|charity|donation)\b/i,
      category: 'charity',
      confidence: 0.8,
    },
    { label: 'a gift', pattern: /\b(gift|birthday|eidi)\b/i, category: 'gifts', confidence: 0.72 },
  ];

/**
 * The rule categoriser.
 *
 * Pure and stateless: everything it needs is in the signal. That is what makes
 * it testable without a database and what lets the relay call it inside a
 * transaction without worrying about what it might touch.
 */
export class RuleCategorizer implements Categorizer {
  async categorize(signal: CategorySignal): Promise<CategoryVerdict> {
    return categorizeSync(signal);
  }
}

/**
 * The rules, as a pure function.
 *
 * Exported separately from the class so the unit tests can be a table of inputs
 * and expected verdicts with no `await` and no instance — the arithmetic here is
 * simple enough that a test which reads like a specification is worth more than
 * one that exercises the wrapper.
 */
export function categorizeSync(signal: CategorySignal): CategoryVerdict {
  const { kind, direction, subKind, note } = signal;

  // --- Money arriving ---------------------------------------------------------
  //
  // Checked first, and by direction rather than by kind, because *every* kind
  // here has an inbound form: a received payment, a redeemed voucher, a
  // delivered remittance, a refunded bill. A rule table organised by kind would
  // need an inbound branch in each and would eventually miss one.
  if (direction === 'in') {
    if (kind === 'savings') {
      return { category: 'profit', confidence: 1, reason: 'Profit credited to a savings pocket' };
    }
    // The owner moving their business's settled money to themselves: income to
    // them, and certain — the platform made the movement and knows what it is.
    if (kind === 'merchant_withdrawal') {
      return { category: 'received', confidence: 1, reason: 'Withdrawn from your business balance' };
    }
    // Your own cash, paid in at an agent (P7.2): not income — the money was
    // already yours, in your pocket.
    if (kind === 'agent_cash') {
      return { category: 'transfer', confidence: 1, reason: 'Your own cash, paid in at an agent' };
    }
    // A chargeback credit is a card purchase coming back, the same as a refund
    // from the cardholder's side — filing it as "received" would count a
    // disputed purchase as income.
    if (subKind === 'refund' || subKind === 'returned' || subKind === 'refunded' || subKind === 'chargeback') {
      return { category: 'refund', confidence: 0.95, reason: `A ${kind} came back` };
    }
    return { category: 'received', confidence: 0.9, reason: `Money arrived via ${kind}` };
  }

  // --- Money leaving ----------------------------------------------------------

  switch (kind) {
    case 'bill': {
      // The one certain case: the biller told us its category.
      const mapped = subKind ? BILL_CATEGORY[subKind] : undefined;
      if (mapped) {
        return { category: mapped, confidence: 1, reason: `Biller category "${subKind}"` };
      }
      return { category: 'bills', confidence: 0.85, reason: 'A bill with no known category' };
    }

    case 'topup':
      return { category: 'telecom', confidence: 1, reason: 'Mobile top-up' };

    case 'donation':
      return { category: 'charity', confidence: 1, reason: 'Donation to a listed cause' };

    case 'voucher':
      return { category: 'gifts', confidence: 0.95, reason: 'Voucher purchase' };

    case 'remittance':
      /*
       * `family`, not `transfer`, and it is a judgement worth naming. A
       * cross-border remittance in this product is overwhelmingly somebody
       * supporting relatives — that is what the corridor list is for. It is
       * still a guess, which is what the confidence says, and the user can
       * correct it in one tap.
       */
      return { category: 'family', confidence: 0.75, reason: 'Money sent abroad' };

    case 'savings':
      // Not spending. The money is still theirs — the same reasoning ADR-010
      // uses to keep a savings deposit out of the outbound limit.
      return { category: 'savings', confidence: 1, reason: 'Moved into a savings pocket' };

    case 'transfer':
      // A bank transfer leaves the platform, but to an account the sender named
      // — which is as often their own as anyone else's. Unknowable from here.
      return { category: 'transfer', confidence: 0.8, reason: 'Bank transfer out' };

    case 'payment':
    case 'link_payment': {
      // A person-to-person send. The note is the only signal there is, and most
      // of the time there is no note.
      const hint = note ? NOTE_HINTS.find((h) => h.pattern.test(note)) : undefined;
      if (hint) {
        return {
          category: hint.category,
          confidence: hint.confidence,
          reason: `The note mentions ${hint.label}`,
        };
      }
      return {
        category: 'people',
        confidence: 0.6,
        reason: 'Sent to a person, with nothing to narrow it down',
      };
    }

    case 'merchant_payment': {
      /*
       * Paying a shop is shopping until something says otherwise. The note here
       * is the merchant's own order description ("2 x chai"), which is a better
       * signal than a person's note — so the hints still get first say.
       */
      const hint = note ? NOTE_HINTS.find((h) => h.pattern.test(note)) : undefined;
      if (hint) {
        return { category: hint.category, confidence: hint.confidence, reason: `The order mentions ${hint.label}` };
      }
      return { category: 'shopping', confidence: 0.8, reason: 'Paid a FinFusion merchant' };
    }

    case 'card':
      /*
       * Below the review threshold on purpose. A card is used everywhere — a
       * supermarket, a pharmacy, a fuel pump — and the network message this
       * sees carries only a name, so "shopping" is a guess the user is asked to
       * confirm rather than one asserted into their budget.
       */
      return { category: 'shopping', confidence: 0.65, reason: 'Card purchase' };

    case 'merchant_refund':
      // Only reachable with direction 'out', which a refund never has; handled
      // by the inbound branch above. Stated rather than left to the default so
      // the switch stays exhaustive over the feed's kinds.
      return { category: 'refund', confidence: 0.95, reason: 'A merchant refund' };

    case 'merchant_withdrawal':
      // Inbound only, like a refund; here so the switch stays exhaustive.
      return { category: 'received', confidence: 1, reason: 'Withdrawn from your business balance' };

    case 'agent_cash':
      // Taking your own money out as cash is not spending it — it is spent
      // later, in cash, where no category can follow it.
      return { category: 'transfer', confidence: 1, reason: 'Taken out as cash at an agent' };

    default:
      /*
       * Unreachable while `ActivityKind` is exhaustive above, and reached the
       * moment somebody adds a new kind. Returning `uncategorised` at low
       * confidence is right: a new kind of movement showing up as "needs review"
       * is a prompt to write a rule, whereas defaulting it to `people` would
       * file it silently and wrongly.
       */
      return {
        category: 'uncategorised',
        confidence: 0,
        reason: `No rule for "${String(kind)}" — this kind is newer than the categoriser`,
      };
  }
}
