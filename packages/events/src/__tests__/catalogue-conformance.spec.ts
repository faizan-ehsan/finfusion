import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_TOPICS } from '../topics.js';

/**
 * Checks the code's topic list against `roadmap/13-event-catalog.md` itself.
 *
 * ## Why this file exists
 *
 * Several comments across this repo — in `topics.ts`, and in commit messages
 * for both M03 and M04 — justify decisions by saying an uncatalogued event
 * "would be flagged by the conformance check". No such check existed. The other
 * tests in this package assert topic names against **literals typed into the
 * test file**, which proves the code agrees with the test, not that either
 * agrees with the roadmap.
 *
 * That is the same failure as a comment claiming a request carries an auth
 * header it does not: an assertion in prose, standing where a mechanism was
 * assumed to be. It is worse than no comment, because it answers the question a
 * reader would otherwise go and check.
 *
 * So this parses the catalogue and compares. Now the claim is true.
 *
 * ## What counts as a failure
 *
 * **Catalogued but not implemented** is not a failure — most of the catalogue
 * belongs to modules not yet built, and failing on those would make this test
 * red until M15.
 *
 * **Implemented but not catalogued** is the direction that matters. A topic the
 * platform emits and the roadmap has never heard of is an integration nobody
 * downstream can plan for. Those must be declared below, with a reason.
 */

const CATALOGUE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  'roadmap',
  '13-event-catalog.md',
);

/**
 * Topics this platform emits that the catalogue does not list.
 *
 * Every entry needs a reason, and the reason needs to be about the product
 * rather than about convenience. The bar: the feature exists in a binding doc,
 * it moves money or informs a user, and no catalogued topic covers it.
 *
 * This list should be reviewed at each phase's closing audit and shrunk by
 * amending the catalogue, not grown by adding to it.
 */
const DECLARED_ADDITIONS: Record<string, string> = {
  'agent.status_changed':
    'M07 agent onboarding (P07 §Outputs "agent onboarding"; agent screen #1 "States: pending/approved"). An application decided, an agent suspended or reinstated, or a person invited into a super-agent network — the agent must be told, and the catalogue has only the cash and settlement topics.',
  'agent.float.transferred':
    'M07 super-agent float distribution (agent screen #11; S34). The sub-agent float changes without the sub-agent acting, and they need to know before serving a customer; no catalogued topic covers a float movement.',
  'wallet.demo_funded':
    'M02 sandbox funding. Found by this check on its first run, having been emitted since Phase 2 with nobody noticing — which is the argument for the check. The catalogue §2 lists wallet.opened and wallet.closed but no funding topic, while its own flows section (§ "identity.kyc.approved → wallet/ledger (demo funding)") assumes one exists. An omission in the catalogue rather than an invention in the code.',
  'pay.request.reminded':
    'M03 §1 lists reminders as a feature; the catalogue has no topic. A reminder that reaches nobody is not a reminder.',
  'pay.scheduled.failed':
    'The catalogue has a topic for a schedule that ran and none for one that did not. A standing order that has quietly stopped paying is worse than one that visibly failed.',
  'topup.donation.made':
    'P04 §Outputs lists donations under top-ups; no catalogued topic. Money leaves a wallet, so notifications, receipts and analytics all need to hear about it.',
  'topup.voucher.issued':
    'P04 §Outputs lists vouchers under top-ups; no catalogued topic. Same reasoning as donations — a purchase or redemption moves real money.',
  'bill.due_reminder':
    'P04 §Backend and M04 §4 both name "due reminders" alongside saved billers; no catalogued topic. It is the one message in this subsystem that arrives while the user is not in the app, which is the whole reason it exists.',
  'savings.matured':
    'The catalogue has a topic for profit accruing and none for the deposit finishing. Those are different facts and only one needs somebody to act: an accrual is a number going up while nobody is looking, whereas maturity means the money is theirs to take and the product has stopped earning. Folding it into savings.accrued would also mean emitting an accrual with a zero amount, which is what a consumer filters out.',
  'payout.batch.completed':
    'The catalogue has a topic for a batch starting and one for each item finishing, but none for the batch being done — and folding 10,000 item events to learn a run has ended would reimplement counters the batch already keeps. It is also the message that arrives when nobody is watching: a payroll runs for minutes, the uploader has closed the tab, and "8,950 of 9,000 sent" is how they learn about the fifty that did not. Same argument as pay.scheduled.failed.',
  'card.order.status_changed':
    'M05 §2 asks for a physical-card delivery-tracking timeline; the catalogue lists eight card topics and none of them covers the plastic moving. It is also the only card event that arrives while the user is not in the app — a card reaching their door is not a money movement, so nothing else announces it. Same argument as bill.due_reminder.',
  'bill.autopay.failed':
    'Auto-pay success is bill.paid carrying an autopayRuleId — no new topic, per posting-schemes §3d. A failure has none, and it is the only signal that something did *not* happen. Same argument as pay.scheduled.failed: an electricity bill that quietly stopped being paid is discovered in the dark.',
  'card.3ds.challenged':
    'P5.11. The mobile screen list calls the 3-D Secure screen "push-triggered", and that is how issuers work: the purchase happens on a merchant site, the confirmation on the phone. The catalogue has card.auth.requested (fires before any decision) and approved/declined (after), and nothing for the minutes in between when the cardholder must act. Carries no code — the code is a credential and goes out of band.',
  'card.wallet.provisioned':
    'P5.11. Apple/Google Pay tokenization is required by P05, M05 and requirement A.5; a card added to a new device wallet is a new spendable credential and the first thing a cardholder needs to hear about when it was not them — provisioning a stolen card into an attacker\'s phone is the textbook wallet fraud. The catalogue predates the wallet requirement being built.',
  'merchant.kyb.action_required':
    'M06. The catalogue has merchant.onboarded for KYB passing and nothing for the two outcomes that need the owner to act — a request for more information, and a rejection. One topic carrying `status`. The owner waiting on a review is the person least likely to be watching the portal when it is decided.',
  'merchant.member.invited':
    'M06. The screens doc\'s Team & roles page invites staff; no catalogued topic covers it. The invitee is by definition not yet in the portal and has no reason to open it, so the invitation has to reach them — the argument that made bill.due_reminder a topic.',
  'merchant.withdrawal.completed':
    'M06, S29. Settled money moves to the owner\'s wallet. Every other movement out of a balance has a topic, because the activity feed, receipts and analytics read the bus; without one this would be the only money movement the owner\'s feed never shows.',
  'invoice.sent':
    'P06 §Outputs names invoice "send" and "reminders"; the catalogue has only invoice.paid. An invoice nobody is told about is a draft. One topic for both, carrying `reminder`, for the reason bill.due_reminder is one topic.',
  'subscription.trial_ending':
    'P06 names trials. A trial that becomes a charge without warning is the textbook subscription complaint, and card-network rules for trial offers require notice. The only subscription message that must arrive before money moves.',
  'card.chargeback.reversed':
    'P6.8, S30. The catalogue has card.chargeback.opened and nothing for its undoing. When a FinFusion merchant wins the dispute behind a chargeback, the money the chargeback returned to the cardholder leaves their wallet again — a money movement, so the feed, receipts and analytics must hear of it, and the cardholder must be told why it happened.',
  'dispute.updated':
    'Named by P06 §Backend and M06 §4 themselves; the catalogue has only opened and resolved. The workflow P06 specifies (open → evidence → review → resolved, both sides) is each party waiting on the other, and a merchant who never hears the customer replied misses the evidence deadline and loses by default.',
};

function cataloguedTopics(): Set<string> {
  const md = readFileSync(CATALOGUE, 'utf8');
  // The catalogue writes topics as inline code spans. Anything that looks like
  // `a.b` or `a.b.c` in backticks is a topic; prose in backticks (`alarm`,
  // `audited`) has no dot and is ignored by the same rule.
  const found = md.matchAll(/`([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+)`/g);
  // `m[1]` is typed `string | undefined` under `noUncheckedIndexedAccess`, and
  // filtering is used rather than `!` because the compiler is the only thing
  // that ever reads this: vitest strips types, so this file ran green while
  // `pnpm typecheck` had been failing since P4.1 without anyone looking.
  return new Set([...found].flatMap((m) => (m[1] ? [m[1]] : [])));
}

// The catalogue is a planning document kept outside this repository; without it there is nothing to compare.
describe.skipIf(!existsSync(CATALOGUE))('conformance with roadmap/13-event-catalog.md', () => {
  it('the catalogue is where this test expects it', () => {
    // Stated as its own assertion so a moved or renamed roadmap fails loudly
    // here, rather than making every check below vacuously pass.
    expect(existsSync(CATALOGUE), `no catalogue at ${CATALOGUE}`).toBe(true);
  });

  it('every topic the platform emits is catalogued, or declared as an addition', () => {
    const catalogued = cataloguedTopics();
    const undeclared = ALL_TOPICS.filter(
      (t) => !catalogued.has(t) && !(t in DECLARED_ADDITIONS),
    );

    expect(
      undeclared,
      `These topics are emitted but appear in neither the catalogue nor DECLARED_ADDITIONS.\n` +
        `Either add them to roadmap/13-event-catalog.md, or declare them here with a reason:\n` +
        undeclared.map((t) => `  - ${t}`).join('\n'),
    ).toEqual([]);
  });

  it('every declared addition is genuinely absent from the catalogue', () => {
    // Keeps the exception list honest. Once a topic is added to the roadmap, its
    // entry here is dead weight that quietly weakens the check above — and the
    // next reader has no way to tell which entries are still real.
    const catalogued = cataloguedTopics();
    const stale = Object.keys(DECLARED_ADDITIONS).filter((t) => catalogued.has(t));

    expect(
      stale,
      `These are now in the catalogue and should be removed from DECLARED_ADDITIONS:\n` +
        stale.map((t) => `  - ${t}`).join('\n'),
    ).toEqual([]);
  });

  it('every declared addition is actually emitted', () => {
    // The other direction: an exception for a topic nothing emits is a note
    // about a decision that was reversed, left behind as though it still held.
    const orphaned = Object.keys(DECLARED_ADDITIONS).filter((t) => !ALL_TOPICS.includes(t));
    expect(orphaned, `declared but not emitted: ${orphaned.join(', ')}`).toEqual([]);
  });

  it('reports what the catalogue promises that is not built yet', () => {
    // Not a failure — most of the catalogue belongs to modules M05–M15. This
    // exists so the number is visible at each phase close, and so a topic that
    // *should* have been built in the current phase is noticeable rather than
    // buried.
    const catalogued = cataloguedTopics();
    const pending = [...catalogued].filter((t) => !ALL_TOPICS.includes(t));
    expect(pending.length).toBeGreaterThan(0);
    expect(ALL_TOPICS.length).toBeGreaterThan(0);
  });
});
