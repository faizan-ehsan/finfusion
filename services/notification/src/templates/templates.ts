/**
 * Localized notification templates (EN + Urdu). Simple {{var}} interpolation.
 * Used to render in-app/email/SMS/push content per the user's locale.
 */
export type Locale = 'en' | 'ur';
interface Template {
  category: string;
  en: { title: string; body: string };
  ur: { title: string; body: string };
}

export const TEMPLATES: Record<string, Template> = {
  'security.otp': {
    category: 'security',
    en: { title: 'Your FinFusion code', body: 'Your verification code is {{code}}. It expires in 5 minutes.' },
    ur: { title: 'آپ کا فن فیوژن کوڈ', body: 'آپ کا تصدیقی کوڈ {{code}} ہے۔ یہ 5 منٹ میں ختم ہو جائے گا۔' },
  },
  'security.login': {
    category: 'security',
    en: { title: 'New sign-in', body: 'A new sign-in to your account was detected from {{device}}.' },
    ur: { title: 'نیا سائن اِن', body: 'آپ کے اکاؤنٹ میں {{device}} سے نیا سائن اِن ہوا ہے۔' },
  },
  'kyc.approved': {
    category: 'account',
    en: { title: 'Verification approved', body: 'Your account is now {{tier}}. Enjoy higher limits!' },
    ur: { title: 'تصدیق منظور', body: 'آپ کا اکاؤنٹ اب {{tier}} ہے۔ زیادہ حدود سے لطف اٹھائیں!' },
  },
  'kyc.rejected': {
    category: 'account',
    en: { title: 'Verification needs attention', body: 'We could not verify your details: {{reason}}.' },
    ur: { title: 'تصدیق پر توجہ درکار', body: 'ہم آپ کی تفصیلات کی تصدیق نہیں کر سکے: {{reason}}۔' },
  },
  // Phase 0–7 audit: the code email with the account's anti-phishing code in it (M01 §1).
  'security.otp_protected': {
    category: 'security',
    en: {
      title: 'Your FinFusion code',
      body: 'Your verification code is {{code}}. It expires in 5 minutes. Your anti-phishing code is {{antiPhishing}} — an email without it is not from FinFusion.',
    },
    ur: {
      title: 'آپ کا فن فیوژن کوڈ',
      body: 'آپ کا تصدیقی کوڈ {{code}} ہے، جو 5 منٹ میں ختم ہو جائے گا۔ آپ کا اینٹی فشنگ کوڈ {{antiPhishing}} ہے — جس ای میل میں یہ نہ ہو وہ فن فیوژن کی نہیں۔',
    },
  },
  // Phase 0–7 audit: the reviewers' SLA reminder (M01 §4) and the daily digest.
  'kyc.review_overdue': {
    category: 'account',
    en: {
      title: 'Verifications waiting too long',
      body: '{{count}} identity case(s) have waited more than {{hours}} hours for a review.',
    },
    ur: {
      title: 'تصدیق کے کیس دیر سے منتظر',
      body: '{{count}} شناختی کیس {{hours}} گھنٹے سے زیادہ سے جائزے کے منتظر ہیں۔',
    },
  },
  'digest.daily': {
    category: 'account',
    en: { title: 'Your daily summary', body: 'You have {{count}} notifications you have not read yet.' },
    ur: { title: 'آپ کا روزانہ خلاصہ', body: 'آپ کی {{count}} اطلاعات ابھی پڑھی نہیں گئیں۔' },
  },
  // --- Money Core (M02) ---
  // Keys mirror the event-catalog topic names (roadmap/13-event-catalog.md §2).
  'fx.alert.triggered': {
    category: 'money',
    en: {
      title: '{{pair}} hit your target',
      body: '{{pair}} is now {{rate}} ({{direction}} your {{threshold}} alert). Tap to convert.',
    },
    ur: {
      title: '{{pair}} آپ کے ہدف پر پہنچ گیا',
      body: '{{pair}} اب {{rate}} ہے (آپ کے {{threshold}} الرٹ سے {{direction}})۔ تبدیل کرنے کے لیے دبائیں۔',
    },
  },
  // Only sent for *automatic* conversions — a manual convert already shows a
  // receipt on screen, so notifying again would be noise.
  'fx.converted': {
    category: 'money',
    en: {
      title: 'Auto-convert ran',
      body: 'Converted {{fromAmount}} {{fromAsset}} to {{toAmount}} {{toAsset}} at {{rate}}.',
    },
    ur: {
      title: 'خودکار تبدیلی مکمل',
      body: '{{fromAmount}} {{fromAsset}} کو {{rate}} پر {{toAmount}} {{toAsset}} میں تبدیل کیا گیا۔',
    },
  },
  'wallet.demo_funded': {
    category: 'money',
    en: {
      title: 'Your sandbox wallets are ready',
      body: 'We added demo balances to {{count}} wallets so you can explore FinFusion.',
    },
    ur: {
      title: 'آپ کے سینڈ باکس والیٹ تیار ہیں',
      body: 'ہم نے {{count}} والیٹس میں ڈیمو بیلنس شامل کیا تاکہ آپ فن فیوژن آزما سکیں۔',
    },
  },
  // --- Payments I (M03) ---
  // Two templates for one topic: the sender and the recipient of the same
  // payment need different words, and a single "money moved" message that both
  // parties receive would read as nonsense to one of them.
  'pay.p2p.sent': {
    category: 'money',
    en: {
      title: 'You sent {{amount}} {{asset}}',
      body: 'Your payment to {{counterparty}} went through.{{noteSuffix}}',
    },
    ur: {
      title: 'آپ نے {{amount}} {{asset}} بھیجے',
      body: '{{counterparty}} کو آپ کی ادائیگی مکمل ہو گئی۔{{noteSuffix}}',
    },
  },
  'pay.p2p.received': {
    category: 'money',
    en: {
      title: 'You received {{amount}} {{asset}}',
      body: '{{counterparty}} sent you money.{{noteSuffix}}',
    },
    ur: {
      title: 'آپ کو {{amount}} {{asset}} موصول ہوئے',
      body: '{{counterparty}} نے آپ کو رقم بھیجی۔{{noteSuffix}}',
    },
  },
  'pay.request.created': {
    category: 'money',
    en: {
      title: '{{requester}} asked you for {{amount}} {{asset}}',
      body: 'Open FinFusion to pay or decline.{{noteSuffix}}',
    },
    ur: {
      title: '{{requester}} نے آپ سے {{amount}} {{asset}} طلب کیے',
      body: 'ادائیگی یا انکار کے لیے فن فیوژن کھولیں۔{{noteSuffix}}',
    },
  },
  'pay.request.reminded': {
    category: 'money',
    en: {
      title: 'Reminder: {{amount}} {{asset}} for {{requester}}',
      body: 'This request is still waiting on you.',
    },
    ur: {
      title: 'یاد دہانی: {{requester}} کے لیے {{amount}} {{asset}}',
      body: 'یہ درخواست ابھی تک آپ کی منتظر ہے۔',
    },
  },
  'pay.link.paid': {
    category: 'money',
    en: {
      title: 'You received {{amount}} {{asset}}',
      body: '{{payer}} paid you{{via}}.',
    },
    ur: {
      title: 'آپ کو {{amount}} {{asset}} موصول ہوئے',
      body: '{{payer}} نے آپ کو ادائیگی کی{{via}}۔',
    },
  },
  'transfer.bank.initiated': {
    category: 'money',
    en: {
      title: 'Sending {{amount}} {{asset}} to {{beneficiary}}',
      body: 'On its way via {{rail}}. We will tell you when it lands.',
    },
    ur: {
      title: '{{beneficiary}} کو {{amount}} {{asset}} بھیجے جا رہے ہیں',
      body: '{{rail}} کے ذریعے روانہ۔ پہنچنے پر ہم آپ کو بتا دیں گے۔',
    },
  },
  'transfer.bank.settled': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} arrived',
      body: 'Your transfer to {{beneficiary}} has been paid out.',
    },
    ur: {
      title: '{{amount}} {{asset}} پہنچ گئے',
      body: '{{beneficiary}} کو آپ کی رقم ادا کر دی گئی۔',
    },
  },
  // Deliberately says the money is back. The first question anyone asks about a
  // failed transfer is "where is my money", and the answer belongs in the title
  // rather than three taps away.
  'transfer.bank.returned': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} came back — nothing was charged',
      body: 'The bank returned your transfer to {{beneficiary}}. {{reason}}',
    },
    ur: {
      title: '{{amount}} {{asset}} واپس آ گئے — کوئی فیس نہیں لی گئی',
      body: 'بینک نے {{beneficiary}} کو آپ کی رقم واپس کر دی۔ {{reason}}',
    },
  },
  'pay.scheduled.executed': {
    category: 'money',
    en: {
      title: '{{name}}: {{amount}} {{asset}} sent',
      body: 'Your scheduled payment went out as planned.',
    },
    ur: {
      title: '{{name}}: {{amount}} {{asset}} بھیج دیے گئے',
      body: 'آپ کی شیڈول شدہ ادائیگی منصوبے کے مطابق ہو گئی۔',
    },
  },
  /**
   * The one notification in the set that reports an *absence*.
   *
   * The title names the schedule rather than the error, because "Rent did not
   * go out" is the sentence that makes someone act; "payment failed" could be
   * anything. The reason follows in the body, where it belongs.
   */
  'pay.scheduled.failed': {
    category: 'money',
    en: {
      title: '{{name}} did not go out',
      body: 'We could not complete it: {{reason}}',
    },
    ur: {
      title: '{{name}} ادا نہیں ہو سکی',
      body: 'ہم اسے مکمل نہیں کر سکے: {{reason}}',
    },
  },
  // --- Payments II (M04) ---
  /**
   * Bill paid.
   *
   * The reference is in the body, not the title, and that ordering is the whole
   * design of this one. "Your electricity bill is paid" is the sentence someone
   * needs to see on a lock screen; a fourteen-digit consumer number in the
   * title is unreadable there and pushes the useful words off the end. But the
   * number has to be *somewhere* — it is what a person checks when a biller
   * later claims they were never paid.
   *
   * There is deliberately no `bill.fetched` template. A user looking up a bill
   * is looking at the screen that did it, and a notification tray that reports
   * what you are currently doing is one people stop reading.
   */
  'bill.paid': {
    category: 'money',
    en: {
      title: 'Your {{category}} bill is paid',
      body: '{{amount}} {{asset}} went to the biller. Reference {{reference}}.',
    },
    ur: {
      title: 'آپ کا {{category}} بل ادا ہو گیا',
      body: '{{amount}} {{asset}} بلر کو بھیج دیے گئے۔ حوالہ نمبر {{reference}}۔',
    },
  },
  /**
   * A bill is coming.
   *
   * The days are in the title because that is the part that decides whether
   * someone acts now or later, and it is the only number that changes between
   * an ordinary reminder and an urgent one.
   */
  'bill.due_reminder': {
    category: 'money',
    en: {
      title: '{{billerName}} bill due in {{days}} days',
      body: '{{amount}} {{asset}} for {{reference}}. Pay it from the app before {{dueDate}}.',
    },
    ur: {
      title: '{{billerName}} کا بل {{days}} دن میں واجب الادا ہے',
      body: '{{reference}} کے لیے {{amount}} {{asset}}۔ {{dueDate}} سے پہلے ایپ سے ادا کریں۔',
    },
  },

  /**
   * Auto-pay did not pay.
   *
   * The most important message in this module, for the reason
   * `pay.scheduled.failed` was the most important in M03: every other
   * notification confirms something that happened, and this is the only one
   * that reports an absence. A bill nobody paid is discovered when the
   * electricity goes off.
   *
   * The title says the bill was not paid rather than naming the cause, because
   * "your electricity bill was not paid" is the sentence that makes someone
   * act. The reason follows in the body, where a person who is already paying
   * attention will read it.
   */
  'bill.autopay.failed': {
    category: 'money',
    en: {
      title: '{{billerName}} bill was not paid',
      body: '{{reason}}{{pausedSuffix}}',
    },
    ur: {
      title: '{{billerName}} کا بل ادا نہیں ہوا',
      body: '{{reason}}{{pausedSuffix}}',
    },
  },
  /**
   * A recharge went through.
   *
   * The number is in the title because the payer is frequently not the person
   * holding the phone — "you topped up 5.00" answers the wrong question when
   * you have three family numbers saved.
   */
  'topup.completed': {
    category: 'money',
    en: {
      title: '{{msisdn}} topped up',
      body: '{{amount}} {{asset}} added to {{what}}.',
    },
    ur: {
      title: '{{msisdn}} پر بیلنس ڈال دیا گیا',
      body: '{{what}} میں {{amount}} {{asset}} شامل کر دیے گئے۔',
    },
  },

  'topup.donation.made': {
    category: 'money',
    en: {
      title: 'Thank you — {{amount}} {{asset}} donated',
      body: 'Your donation to {{cause}} is on its way. Your receipt is in the app.',
    },
    ur: {
      title: 'شکریہ — {{amount}} {{asset}} عطیہ کیے گئے',
      body: '{{cause}} کے لیے آپ کا عطیہ بھیج دیا گیا۔ رسید ایپ میں موجود ہے۔',
    },
  },

  /**
   * Voucher bought.
   *
   * There is deliberately no `{{code}}` variable. A notification is stored,
   * pushed and often mirrored to email; putting a bearer instrument in one
   * would undo the reason only a hash of it is in the database.
   */
  'voucher.purchased': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} voucher ready',
      body: 'Open the app to see the code. It is shown once, so keep it somewhere safe.',
    },
    ur: {
      title: '{{amount}} {{asset}} کا واؤچر تیار ہے',
      body: 'کوڈ دیکھنے کے لیے ایپ کھولیں۔ یہ صرف ایک بار دکھایا جاتا ہے، اسے محفوظ رکھیں۔',
    },
  },

  'voucher.redeemed': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} added to your wallet',
      body: 'Your voucher has been redeemed.',
    },
    ur: {
      title: 'آپ کے والٹ میں {{amount}} {{asset}} شامل ہو گئے',
      body: 'آپ کا واؤچر کیش کر لیا گیا ہے۔',
    },
  },
  /**
   * The money reached the recipient.
   *
   * The recipient's name leads, not the corridor or the reference. Somebody
   * sending money home is waiting to hear that *Ayesha* got it; "GB-PK transfer
   * complete" is a sentence written for the system rather than the sender.
   */
  'remittance.delivered': {
    category: 'money',
    en: {
      title: '{{recipient}} received {{amount}} {{asset}}',
      body: 'Your transfer has been delivered.',
    },
    ur: {
      title: '{{recipient}} کو {{amount}} {{asset}} موصول ہو گئے',
      body: 'آپ کی رقم پہنچا دی گئی ہے۔',
    },
  },

  /**
   * Held for a compliance check.
   *
   * Says a person will look at it and that the money is safe meanwhile. A hold
   * that only says "under review" leaves the sender assuming the worst about
   * money they can no longer see, and that assumption is what fills a support
   * queue.
   */
  'remittance.held': {
    category: 'security',
    en: {
      title: 'Your transfer to {{recipient}} is being checked',
      body: 'A routine review — your money is safe and we will update you shortly. {{reason}}',
    },
    ur: {
      title: '{{recipient}} کو بھیجی گئی رقم کی جانچ ہو رہی ہے',
      body: 'یہ ایک معمول کی جانچ ہے — آپ کی رقم محفوظ ہے اور ہم جلد اطلاع دیں گے۔ {{reason}}',
    },
  },

  /**
   * It did not go, and everything came back.
   *
   * `{{sent}}` is the **gross**, fee included, and it is in the body on purpose:
   * a sender who was charged 1.29 to send 100.00 needs to see 101.29 returned,
   * or they will reasonably conclude they were charged for nothing.
   */
  'remittance.refunded': {
    category: 'money',
    en: {
      title: 'Transfer to {{recipient}} returned',
      body: '{{reason}} {{sent}} {{sentAsset}} is back in your wallet, including the fee.',
    },
    ur: {
      title: '{{recipient}} کو بھیجی گئی رقم واپس آ گئی',
      body: '{{reason}} فیس سمیت {{sent}} {{sentAsset}} آپ کے والٹ میں واپس آ گئے ہیں۔',
    },
  },

  'remittance.failed': {
    category: 'money',
    en: {
      title: 'Transfer to {{recipient}} could not be sent',
      body: '{{reason}} Nothing has left your wallet.',
    },
    ur: {
      title: '{{recipient}} کو رقم نہیں بھیجی جا سکی',
      body: '{{reason}} آپ کے والٹ سے کچھ نہیں کٹا۔',
    },
  },

  /**
   * A payout batch finished.
   *
   * Leads with what was paid, then what was not, because a partial run is the
   * normal outcome and the thing the sender has to act on is the remainder.
   * `{{failedSuffix}}` is empty when everything went through, so a clean batch
   * reads as a clean sentence rather than "and 0 failed".
   */
  'payout.batch.completed': {
    category: 'money',
    en: {
      title: '{{paid}} of {{total}} payments sent',
      body: '{{amount}} {{asset}} paid out.{{failedSuffix}}',
    },
    ur: {
      title: '{{total}} میں سے {{paid}} ادائیگیاں بھیج دی گئیں',
      body: '{{amount}} {{asset}} ادا کر دیے گئے۔{{failedSuffix}}',
    },
  },

  /**
   * A batch is waiting for a second person.
   *
   * Sent to the *creator*, telling them it has not gone yet — the failure mode
   * of dual approval is a payroll everybody assumes has run.
   */
  'payout.batch.awaiting_approval': {
    category: 'security',
    en: {
      title: 'Payout batch needs approval',
      body: '{{total}} payments totalling {{amount}} {{asset}} will not be sent until someone else approves them.',
    },
    ur: {
      title: 'ادائیگی بیچ کی منظوری درکار ہے',
      body: '{{amount}} {{asset}} کی {{total}} ادائیگیاں کسی اور کی منظوری تک نہیں بھیجی جائیں گی۔',
    },
  },

  /**
   * A term deposit reached its maturity date.
   *
   * The one savings message worth interrupting somebody for. Everything else
   * savings does is a number going up while nobody is looking; this is the day
   * the money stops earning and starts sitting idle, and the user has to do
   * something about it. Nobody opens a banking app to check whether a deposit
   * they made 365 days ago has come due.
   *
   * Principal and profit are separate variables rather than one total on
   * purpose. The total is what they have; the profit is what the product did
   * for them, and it is the number that decides whether they open another one.
   */
  'savings.matured': {
    category: 'money',
    en: {
      title: '{{name}} has matured',
      body: 'Your {{principal}} {{asset}} deposit earned {{profit}} {{asset}}. The full {{total}} {{asset}} is yours to withdraw or roll over.',
    },
    ur: {
      title: '{{name}} مکمل ہو گیا',
      body: 'آپ کی {{principal}} {{asset}} کی رقم نے {{profit}} {{asset}} منافع کمایا۔ پوری {{total}} {{asset}} نکلوانے یا دوبارہ رکھنے کے لیے دستیاب ہے۔',
    },
  },

  /**
   * A savings goal was reached.
   *
   * The counterpart to maturity for the other kind of pocket. A goal has no
   * maturity date — it has a target, and the moment it is met is the moment the
   * saving worked. Sending it is the difference between a feature that quietly
   * accumulates and one the user feels.
   *
   * Note there is deliberately **no** `savings.accrued` template. Accrual fires
   * once per pocket per day; a notification for each would be the clearest
   * possible way to teach somebody to ignore this app's notifications. The
   * balance is on screen 54 whenever they want it.
   */
  'savings.goal.reached': {
    category: 'money',
    en: {
      title: '{{name}} is fully funded',
      body: 'You have saved {{target}} {{asset}}. Withdraw it whenever you need it.',
    },
    ur: {
      title: '{{name}} کا ہدف پورا ہو گیا',
      body: 'آپ نے {{target}} {{asset}} جمع کر لیے ہیں۔ جب ضرورت ہو نکلوا لیں۔',
    },
  },

  // --- Cards (M05) -----------------------------------------------------------
  //
  // The seven keys `CardOutboxRelay`'s `CARD_TEMPLATES` table sends. All seven
  // were missing, and `template-keys.spec.ts` is the reason that is a sentence
  // in a commit rather than a support ticket: it compares the keys services
  // *send* against the keys defined here, and reported all seven as "keys that
  // would render as an empty title and an empty body, and deliver successfully".
  //
  // That is the precise failure mode this file's own preamble warns about. M05
  // §Outputs asks for "real-time push on every card event", the relay posted
  // faithfully, the notification service accepted every one, and a cardholder
  // would have received seven kinds of blank notification.
  //
  // Deliberately absent, matching the relay's own table: `card.created` (the
  // user is looking at the screen that made it) and `card.auth.requested` (fires
  // before any decision and would double every purchase).

  /*
   * ## Every placeholder below exists in the event that triggers it
   *
   * Checked against `packages/events/src/contracts.ts`, not assumed. The first
   * draft of this block asked for `{{last4}}` on four of these and `{{state}}`
   * on the freeze — none of which any card event carries. Every one would have
   * rendered as an empty string in the middle of a sentence, which is the
   * *second* form of the failure this file's preamble warns about: not a blank
   * notification, but a plausible-looking one with a hole in it.
   *
   * So: `card.captured`, `card.refunded` and `card.chargeback` carry no
   * merchant name, and the copy below does not pretend otherwise.
   */

  /**
   * A purchase went through.
   *
   * The merchant is in the title because that is what makes a legitimate
   * purchase recognisable at a glance — and an illegitimate one alarming. An
   * amount alone is a number the reader has to place.
   */
  'card.authorized': {
    category: 'money',
    en: {
      title: '{{merchantName}} — {{amount}} {{asset}}',
      body: 'Approved on your card. It will show as pending until the merchant takes it.',
    },
    ur: {
      title: '{{merchantName}} — {{amount}} {{asset}}',
      body: 'آپ کے کارڈ سے منظور ہوا۔ ادارہ رقم لینے تک یہ زیرِ التوا دکھے گا۔',
    },
  },

  /**
   * A purchase was refused, and *why* — because the why decides what the user
   * does next.
   *
   * `declineReason` is the sentence the controls engine wrote, which is already
   * addressed to the cardholder ("This card is frozen", "That would go over
   * your daily limit"). Substituting a generic "payment declined" here would
   * throw away the one useful thing the decision produced.
   */
  'card.declined': {
    category: 'money',
    en: {
      title: 'Card declined at {{merchantName}}',
      body: '{{declineReason}} ({{amount}} {{asset}})',
    },
    ur: {
      title: '{{merchantName}} پر کارڈ مسترد ہوا',
      body: '{{declineReason}} ({{amount}} {{asset}})',
    },
  },

  /**
   * The merchant took the money.
   *
   * Worth its own notification rather than folding into the authorization,
   * because the two can differ: a hotel authorizes an estimate and captures the
   * final bill days later, and the captured figure is the one that leaves the
   * account.
   */
  'card.captured': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} taken from your card',
      body: 'The merchant has collected it. {{remainingAuthorized}} {{asset}} of the hold is released.',
    },
    ur: {
      title: 'آپ کے کارڈ سے {{amount}} {{asset}} لے لیے گئے',
      body: 'ادارے نے وصول کر لیے۔ روکی گئی رقم میں سے {{remainingAuthorized}} {{asset}} واپس دستیاب ہیں۔',
    },
  },

  'card.refunded': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} refunded to your card',
      body: '{{reason}}',
    },
    ur: {
      title: 'آپ کے کارڈ پر {{amount}} {{asset}} واپس آ گئے',
      body: '{{reason}}',
    },
  },

  /**
   * A dispute was opened.
   *
   * `security`, not `money`: a chargeback is either the user's own dispute
   * progressing or somebody else disputing in their name, and both are things
   * they should see beside their security alerts rather than among their
   * receipts.
   */
  'card.chargeback': {
    category: 'security',
    en: {
      title: 'Dispute opened for {{amount}} {{asset}}',
      body: '{{reason}} We will keep you posted.',
    },
    ur: {
      title: '{{amount}} {{asset}} کے لیے تنازع درج ہوا',
      body: '{{reason}} ہم آپ کو اطلاع دیتے رہیں گے۔',
    },
  },

  /**
   * P6.8 (S30): the business won the dispute behind a chargeback, so the money
   * the chargeback returned is taken back. The one card movement the cardholder
   * did not start — it has to say why, and that nothing more is owed.
   */
  /**
   * P6.8: a dispute the cardholder raised with a FinFusion business was decided
   * for them, and the business's acquirer returned the money to the card (S20
   * started by the acquirer — the card leg of S28).
   */
  'card.dispute_refunded': {
    category: 'money',
    en: {
      title: 'Your dispute with {{merchantName}} was decided for you',
      body: '{{amount}} {{asset}} is back on your card ending {{cardLast4}}.',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کا تنازع آپ کے حق میں طے ہوا',
      body: '{{amount}} {{asset}} آپ کے کارڈ (آخری ہندسے {{cardLast4}}) پر واپس آ گئے ہیں۔',
    },
  },

  'card.chargeback_reversed': {
    category: 'money',
    en: {
      title: 'Your dispute with {{merchantName}} was decided in their favour',
      body: 'The {{amount}} {{asset}} returned to you for it has been taken back: {{collected}} {{asset}} from your balance. Nothing more is owed.',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کا تنازع ان کے حق میں طے ہوا',
      body: 'اس کے لیے آپ کو واپس کیے گئے {{amount}} {{asset}} واپس لے لیے گئے ہیں: آپ کے بیلنس سے {{collected}} {{asset}}۔ اب کچھ واجب الادا نہیں۔',
    },
  },

  /**
   * Frozen, and unfrozen, as two keys.
   *
   * One event carries both — `card.frozen` with a `frozen` boolean, which
   * `topics.ts` argues for and which is right for a *catalogue*. It is wrong for
   * copy: `{{frozen}}` would render the word "true" at a cardholder.
   *
   * So the relay picks the key from the payload, and both directions are sent.
   * An unfreeze the user did not perform is precisely the event they need to
   * see, and a notification that only fires one way teaches nobody anything.
   */
  'card.frozen': {
    category: 'security',
    en: {
      title: 'Your card is frozen',
      body: 'Nothing can be spent on it until you unfreeze it.',
    },
    ur: {
      title: 'آپ کا کارڈ منجمد ہے',
      body: 'بحال کرنے تک اس سے کچھ خرچ نہیں ہو سکتا۔',
    },
  },

  'card.unfrozen': {
    category: 'security',
    en: {
      title: 'Your card is active again',
      body: 'If this was not you, freeze it and change your password.',
    },
    ur: {
      title: 'آپ کا کارڈ دوبارہ فعال ہے',
      body: 'اگر یہ آپ نے نہیں کیا تو کارڈ منجمد کریں اور پاس ورڈ تبدیل کریں۔',
    },
  },

  /**
   * The plastic moved a stage.
   *
   * One template for all four stages rather than four: the stage is the only
   * thing that differs, and four near-identical templates is four places for
   * the copy to drift apart.
   */
  'card.order_update': {
    category: 'account',
    en: {
      title: 'Your card is {{status}}',
      body: 'Tracking {{trackingRef}}. Follow it in the app.',
    },
    ur: {
      title: 'آپ کا کارڈ {{status}}',
      body: 'ٹریکنگ {{trackingRef}}۔ ایپ میں دیکھیں۔',
    },
  },

  /**
   * A purchase is waiting for the cardholder to say yes or no (P5.11).
   *
   * Merchant and amount in the title for the reason `card.authorized` gives:
   * they are what make "that was me" or "that was not me" a glance rather than
   * a lookup. No code — the event carries none, on purpose; the app asks for
   * one when the challenge screen opens.
   */
  'card.3ds_challenge': {
    category: 'security',
    en: {
      title: 'Confirm {{amount}} {{asset}} at {{merchantName}}',
      body: 'Open the app to approve or deny this purchase. It expires in a few minutes.',
    },
    ur: {
      title: '{{merchantName}} پر {{amount}} {{asset}} کی تصدیق کریں',
      body: 'اس خریداری کو منظور یا مسترد کرنے کے لیے ایپ کھولیں۔ یہ چند منٹ میں ختم ہو جائے گی۔',
    },
  },

  /**
   * The card was added to a phone (P5.11). Security, not account: a wallet
   * token the cardholder did not create is a live way to spend their money,
   * and the body says what to do about it.
   */
  'card.wallet_added': {
    category: 'security',
    en: {
      title: 'Card •••• {{cardLast4}} added to {{walletName}}',
      body: 'It is now on {{deviceName}}. If this was not you, remove it from the card screen and freeze the card.',
    },
    ur: {
      title: 'کارڈ •••• {{cardLast4}} کو {{walletName}} میں شامل کر دیا گیا',
      body: 'یہ اب {{deviceName}} پر ہے۔ اگر یہ آپ نے نہیں کیا تو کارڈ اسکرین سے اسے ہٹا دیں اور کارڈ منجمد کریں۔',
    },
  },

  // --- Merchant suite (M06) ---
  //
  // Category `business`, not `account` or `money`: a shop owner's alerts are
  // about the shop, and the merchant portal's notifications page (#4) filters
  // on exactly this category so a teammate's personal payments stay out of it.

  /** KYB approved — the business can take real money now. */
  'merchant.onboarded': {
    category: 'business',
    en: {
      title: '{{businessName}} is verified',
      body: 'Live payments are switched on. Create a live API key to start accepting real money.',
    },
    ur: {
      title: '{{businessName}} کی تصدیق ہو گئی',
      body: 'لائیو ادائیگیاں فعال ہیں۔ حقیقی رقم وصول کرنے کے لیے لائیو API کلید بنائیں۔',
    },
  },

  /**
   * KYB needs the owner: more information requested, or rejected. One template
   * for both because the reason is the message and the next step is the same —
   * open verification and read it. The `status` stays out of the copy; the
   * reviewer's reason says what it is.
   */
  'merchant.kyb_action_required': {
    category: 'business',
    en: {
      title: '{{businessName}} verification needs you',
      body: '{{reason}} Open business verification to continue.',
    },
    ur: {
      title: '{{businessName}} کی تصدیق کے لیے آپ کی ضرورت ہے',
      body: '{{reason}} جاری رکھنے کے لیے کاروباری تصدیق کھولیں۔',
    },
  },

  /** Somebody was invited to a team. They are not in the portal yet, so this is how they find out. */
  'merchant.member_invited': {
    category: 'business',
    en: {
      title: 'Join {{businessName}} on FinFusion',
      body: '{{invitedByName}} invited you as {{role}}. Accept from the business portal.',
    },
    ur: {
      title: 'فن فیوژن پر {{businessName}} میں شامل ہوں',
      body: '{{invitedByName}} نے آپ کو بطور {{role}} مدعو کیا ہے۔ کاروباری پورٹل سے قبول کریں۔',
    },
  },

  /**
   * A sale, to the team (P6.3). What the business receives into pending — the
   * net — is in the body, because "25.00 paid" and "22.13 coming to you" are
   * different numbers and a shop owner wants the second.
   */
  'merchant.payment_received': {
    category: 'business',
    en: {
      title: '{{merchantName}}: {{amount}} {{asset}} received',
      body: '{{net}} {{asset}} will settle to your balance after fees and the rolling reserve.',
    },
    ur: {
      title: '{{merchantName}}: {{amount}} {{asset}} موصول ہوئے',
      body: 'فیس اور رولنگ ریزرو کے بعد {{net}} {{asset}} آپ کے بیلنس میں آ جائیں گے۔',
    },
  },

  /** A refund went out, to the team — whoever issued it, the rest should know. */
  'merchant.refund_issued': {
    category: 'business',
    en: {
      title: '{{merchantName}} refunded {{amount}} {{asset}}',
      body: '{{feeReturned}} {{asset}} of the processing fee came back with it.',
    },
    ur: {
      title: '{{merchantName}} نے {{amount}} {{asset}} واپس کیے',
      body: 'اس کے ساتھ پروسیسنگ فیس میں سے {{feeReturned}} {{asset}} واپس آ گئے۔',
    },
  },

  /**
   * A business charged the customer's saved method without them present — a
   * renewal, a top-up. The one merchant payment a customer is not watching
   * happen, so the one that must tell them, and say how to stop it.
   */
  'merchant.charged_you': {
    category: 'money',
    en: {
      title: '{{merchantName}} charged you {{amount}} {{asset}}',
      body: 'Using the payment method you saved with them. You can stop this in Settings → Saved with businesses.',
    },
    ur: {
      title: '{{merchantName}} نے آپ سے {{amount}} {{asset}} وصول کیے',
      body: 'آپ کے محفوظ کردہ ادائیگی کے طریقے سے۔ آپ اسے سیٹنگز → کاروباروں کے پاس محفوظ میں روک سکتے ہیں۔',
    },
  },

  /** Money coming back from a business. */
  'merchant.refund_received': {
    category: 'money',
    en: {
      title: '{{merchantName}} refunded you {{amount}} {{asset}}',
      body: 'It is back where you paid from — your FinFusion wallet or card.',
    },
    ur: {
      title: '{{merchantName}} نے آپ کو {{amount}} {{asset}} واپس کیے',
      body: 'رقم وہیں واپس آ گئی ہے جہاں سے آپ نے ادائیگی کی تھی — آپ کا فن فیوژن والیٹ یا کارڈ۔',
    },
  },

  /**
   * A webhook gave up after its last retry (P6.4), to the business's developers.
   * The endpoint and the error are in the body because the fix is on the
   * merchant's server, and the next step — resend once it is fixed — is the
   * one thing nothing else will prompt them to do.
   */
  'merchant.webhook_failed': {
    category: 'business',
    en: {
      title: '{{merchantName}}: a webhook could not be delivered',
      body: '{{eventType}} to {{endpointUrl}} failed {{attempts}} times ({{error}}). Fix the endpoint, then resend it from Developers → Webhooks.',
    },
    ur: {
      title: '{{merchantName}}: ایک ویب ہک نہیں پہنچ سکا',
      body: '{{endpointUrl}} پر {{eventType}} کی ترسیل {{attempts}} بار ناکام ہوئی ({{error}})۔ اینڈ پوائنٹ ٹھیک کریں، پھر ڈویلپرز → ویب ہکس سے دوبارہ بھیجیں۔',
    },
  },

  /**
   * An invoice, to its customer (P6.5) — in the app for a FinFusion customer,
   * by email for anyone else, the same words either way. The link is in the
   * body because an email has nowhere else to put it, and it is the only thing
   * the reader needs.
   */
  'merchant.invoice_sent': {
    category: 'money',
    en: {
      title: '{{merchantName}} sent you invoice {{number}}',
      body: '{{amountDue}} {{asset}} is due by {{dueOn}}. View and pay it here: {{invoiceUrl}}',
    },
    ur: {
      title: '{{merchantName}} نے آپ کو انوائس {{number}} بھیجی',
      body: '{{amountDue}} {{asset}} کی ادائیگی {{dueOn}} تک کرنی ہے۔ یہاں دیکھیں اور ادا کریں: {{invoiceUrl}}',
    },
  },

  /** A reminder about an invoice that is still owed. */
  'merchant.invoice_reminder': {
    category: 'money',
    en: {
      title: 'Reminder: invoice {{number}} from {{merchantName}}',
      body: '{{amountDue}} {{asset}} is still owed, due by {{dueOn}}. Pay it here: {{invoiceUrl}}',
    },
    ur: {
      title: 'یاد دہانی: {{merchantName}} کی انوائس {{number}}',
      body: '{{amountDue}} {{asset}} ابھی واجب الادا ہیں، آخری تاریخ {{dueOn}}۔ یہاں ادا کریں: {{invoiceUrl}}',
    },
  },

  /** An invoice paid in full, to the business. */
  'merchant.invoice_paid': {
    category: 'business',
    en: {
      title: '{{merchantName}}: invoice {{number}} is paid',
      body: 'The last {{amount}} {{asset}} came in. The full {{total}} {{asset}} is paid.',
    },
    ur: {
      title: '{{merchantName}}: انوائس {{number}} ادا ہو گئی',
      body: 'آخری {{amount}} {{asset}} موصول ہو گئے۔ پورے {{total}} {{asset}} ادا ہو گئے۔',
    },
  },

  /** Part of an invoice paid, to the business — with what is still owed. */
  'merchant.invoice_partially_paid': {
    category: 'business',
    en: {
      title: '{{merchantName}}: {{amount}} {{asset}} paid on invoice {{number}}',
      body: '{{amountDue}} {{asset}} of {{total}} {{asset}} is still owed.',
    },
    ur: {
      title: '{{merchantName}}: انوائس {{number}} پر {{amount}} {{asset}} ادا ہوئے',
      body: '{{total}} {{asset}} میں سے {{amountDue}} {{asset}} ابھی واجب الادا ہیں۔',
    },
  },

  // --- Subscriptions (P6.6) ------------------------------------------------------

  /** A subscription period charged to the customer's saved method. */
  'merchant.subscription_charged': {
    category: 'money',
    en: {
      title: '{{merchantName}} charged you {{amount}} {{asset}}',
      body: 'For {{planName}}, paid up to {{periodEndsOn}}. See or cancel it here: {{manageUrl}}',
    },
    ur: {
      title: '{{merchantName}} نے آپ سے {{amount}} {{asset}} وصول کیے',
      body: '{{planName}} کے لیے، {{periodEndsOn}} تک ادا شدہ۔ یہاں دیکھیں یا منسوخ کریں: {{manageUrl}}',
    },
  },

  /** A subscription charge failed and will be tried again — what to do about it. */
  'merchant.subscription_payment_failed': {
    category: 'money',
    en: {
      title: 'Your {{planName}} payment to {{merchantName}} failed',
      body: '{{amount}} {{asset}} could not be charged: {{reason}} We will try again on {{retryOn}}. Pay now or use another method: {{manageUrl}}',
    },
    ur: {
      title: '{{merchantName}} کو آپ کی {{planName}} کی ادائیگی ناکام ہو گئی',
      body: '{{amount}} {{asset}} وصول نہیں ہو سکے: {{reason}} ہم {{retryOn}} کو دوبارہ کوشش کریں گے۔ ابھی ادا کریں یا کوئی اور طریقہ استعمال کریں: {{manageUrl}}',
    },
  },

  /** The last retry failed: the subscription has ended and nothing more will be charged. */
  'merchant.subscription_ended_unpaid': {
    category: 'money',
    en: {
      title: 'Your {{planName}} subscription with {{merchantName}} has ended',
      body: 'The last try to charge {{amount}} {{asset}} failed, so it was cancelled. Nothing more will be charged. {{manageUrl}}',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کی {{planName}} سبسکرپشن ختم ہو گئی',
      body: '{{amount}} {{asset}} وصول کرنے کی آخری کوشش ناکام رہی، اس لیے اسے منسوخ کر دیا گیا۔ مزید کچھ وصول نہیں کیا جائے گا۔ {{manageUrl}}',
    },
  },

  /** Before a free trial turns into a charge — required notice, with the number. */
  'merchant.subscription_trial_ending': {
    category: 'money',
    en: {
      title: 'Your {{planName}} trial with {{merchantName}} ends on {{trialEndsOn}}',
      body: 'Then {{amount}} {{asset}} will be charged to your saved payment method. To avoid it, cancel before then: {{manageUrl}}',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کی {{planName}} آزمائش {{trialEndsOn}} کو ختم ہو گی',
      body: 'اس کے بعد آپ کے محفوظ ادائیگی کے طریقے سے {{amount}} {{asset}} وصول کیے جائیں گے۔ اس سے بچنے کے لیے پہلے منسوخ کر دیں: {{manageUrl}}',
    },
  },

  /** To the business: a subscription charge failed and is being retried. */
  'merchant.subscription_payment_failed_team': {
    category: 'business',
    en: {
      title: '{{merchantName}}: a {{planName}} payment failed',
      body: '{{amount}} {{asset}}, attempt {{attempt}}: {{reason}} The next try is on {{retryOn}}.',
    },
    ur: {
      title: '{{merchantName}}: {{planName}} کی ایک ادائیگی ناکام ہو گئی',
      body: '{{amount}} {{asset}}، کوشش نمبر {{attempt}}: {{reason}} اگلی کوشش {{retryOn}} کو ہو گی۔',
    },
  },

  /** To the business: dunning ran out and a subscription ended unpaid. */
  'merchant.subscription_lost': {
    category: 'business',
    en: {
      title: '{{merchantName}}: a {{planName}} subscription ended unpaid',
      body: 'After {{attempt}} attempts, {{amount}} {{asset}} could not be collected, and the subscription was cancelled.',
    },
    ur: {
      title: '{{merchantName}}: {{planName}} کی ایک سبسکرپشن بغیر ادائیگی کے ختم ہو گئی',
      body: '{{attempt}} کوششوں کے بعد بھی {{amount}} {{asset}} وصول نہیں ہو سکے، اور سبسکرپشن منسوخ کر دی گئی۔',
    },
  },

  /**
   * To the business (P6.7): a settlement run made money available. The net is
   * the headline — it is what can be withdrawn — and the body says where it
   * came from, so "why is it less than my sales?" answers itself.
   */
  'merchant.settlement_completed': {
    category: 'business',
    en: {
      title: '{{merchantName}}: {{net}} {{asset}} is now available',
      body: 'Settled {{settled}} {{asset}} from {{paymentCount}} payments, released {{reserveReleased}} {{asset}} of reserve and repaid {{recovered}} {{asset}}. You can withdraw it to your wallet.',
    },
    ur: {
      title: '{{merchantName}}: {{net}} {{asset}} اب دستیاب ہیں',
      body: '{{paymentCount}} ادائیگیوں سے {{settled}} {{asset}} سیٹل ہوئے، ریزرو سے {{reserveReleased}} {{asset}} جاری ہوئے اور {{recovered}} {{asset}} واپس ادا ہوئے۔ آپ یہ رقم اپنے والیٹ میں نکال سکتے ہیں۔',
    },
  },

  /** To the owner: their withdrawal arrived in their own wallet (S29). */
  'merchant.withdrawal_completed': {
    category: 'money',
    en: {
      title: '{{amount}} {{asset}} is in your wallet',
      body: 'Withdrawn from {{merchantName}}. Spend it, or pay it out to your bank from your wallet.',
    },
    ur: {
      title: '{{amount}} {{asset}} آپ کے والیٹ میں آ گئے',
      body: '{{merchantName}} سے نکالے گئے۔ انہیں خرچ کریں، یا اپنے والیٹ سے بینک میں منتقل کریں۔',
    },
  },

  // --- P6.8 disputes: to the business's team ------------------------------------------

  /** A customer disputed a payment: money is frozen and the evidence clock is running. */
  'merchant.dispute_opened': {
    category: 'business',
    en: {
      title: '{{merchantName}}: a customer disputed {{amount}} {{asset}}',
      body: '{{frozen}} {{asset}} is frozen while it is decided. Respond with your evidence by {{evidenceDueOn}}, or the dispute is decided for the customer.',
    },
    ur: {
      title: '{{merchantName}}: ایک گاہک نے {{amount}} {{asset}} پر تنازع کیا',
      body: 'فیصلہ ہونے تک {{frozen}} {{asset}} منجمد ہیں۔ {{evidenceDueOn}} تک اپنے ثبوت کے ساتھ جواب دیں، ورنہ فیصلہ گاہک کے حق میں ہو گا۔',
    },
  },

  /** The same, arriving from a card issuer as a chargeback: the cardholder already has their money. */
  'merchant.chargeback_opened': {
    category: 'business',
    en: {
      title: '{{merchantName}}: a card payment of {{amount}} {{asset}} was charged back',
      body: 'The cardholder’s bank returned it to them. {{frozen}} {{asset}} is frozen; respond with your evidence by {{evidenceDueOn}} to win it back.',
    },
    ur: {
      title: '{{merchantName}}: {{amount}} {{asset}} کی کارڈ ادائیگی واپس لے لی گئی (چارج بیک)',
      body: 'کارڈ ہولڈر کے بینک نے رقم انہیں واپس کر دی ہے۔ {{frozen}} {{asset}} منجمد ہیں؛ رقم واپس جیتنے کے لیے {{evidenceDueOn}} تک اپنے ثبوت کے ساتھ جواب دیں۔',
    },
  },

  'merchant.dispute_customer_replied': {
    category: 'business',
    en: {
      title: '{{merchantName}}: the customer replied in a dispute',
      body: 'New in the dispute over {{amount}} {{asset}}. Open it in Disputes to see what they sent.',
    },
    ur: {
      title: '{{merchantName}}: گاہک نے تنازع میں جواب دیا',
      body: '{{amount}} {{asset}} کے تنازع میں نیا پیغام۔ انہوں نے کیا بھیجا، دیکھنے کے لیے اسے تنازعات میں کھولیں۔',
    },
  },

  /** The deadline passed with evidence on file but unsubmitted: it went for review as it stood. */
  'merchant.dispute_under_review': {
    category: 'business',
    en: {
      title: '{{merchantName}}: your dispute response is being reviewed',
      body: 'The deadline passed, so the evidence you added for the {{amount}} {{asset}} dispute was submitted as it stood. You will hear when it is decided.',
    },
    ur: {
      title: '{{merchantName}}: آپ کے تنازع کے جواب کا جائزہ لیا جا رہا ہے',
      body: 'آخری تاریخ گزر گئی، اس لیے {{amount}} {{asset}} کے تنازع کے لیے آپ کے شامل کردہ ثبوت جیسے تھے ویسے ہی جمع کر دیے گئے۔ فیصلہ ہونے پر آپ کو بتایا جائے گا۔',
    },
  },

  /** FinFusion's reviewer wrote in the thread — to both sides, so the words suit either. */
  'merchant.dispute_reviewer_message': {
    category: 'business',
    en: {
      title: 'A message from FinFusion about a dispute',
      body: 'The reviewer of the {{amount}} {{asset}} dispute with {{merchantName}} added a message. Open the dispute to read it and reply.',
    },
    ur: {
      title: 'ایک تنازع کے بارے میں فن فیوژن کا پیغام',
      body: '{{merchantName}} کے ساتھ {{amount}} {{asset}} کے تنازع کا جائزہ لینے والے نے ایک پیغام شامل کیا ہے۔ پڑھنے اور جواب دینے کے لیے تنازع کھولیں۔',
    },
  },

  'merchant.dispute_won': {
    category: 'business',
    en: {
      title: '{{merchantName}}: you won the dispute over {{amount}} {{asset}}',
      body: 'The frozen money is back in your balance.',
    },
    ur: {
      title: '{{merchantName}}: آپ {{amount}} {{asset}} کا تنازع جیت گئے',
      body: 'منجمد رقم آپ کے بیلنس میں واپس آ گئی ہے۔',
    },
  },

  'merchant.dispute_lost': {
    category: 'business',
    en: {
      title: '{{merchantName}}: the dispute over {{amount}} {{asset}} was decided for the customer',
      body: '{{repaid}} {{asset}} was returned to them and a {{disputeFee}} {{asset}} dispute fee charged. Anything your balance could not cover is repaid from your next settlements.',
    },
    ur: {
      title: '{{merchantName}}: {{amount}} {{asset}} کا تنازع گاہک کے حق میں طے ہوا',
      body: '{{repaid}} {{asset}} انہیں واپس کیے گئے اور {{disputeFee}} {{asset}} تنازع فیس لی گئی۔ جو آپ کا بیلنس پورا نہ کر سکا، وہ آپ کی اگلی سیٹلمنٹس سے ادا ہو گا۔',
    },
  },

  'merchant.dispute_withdrawn': {
    category: 'business',
    en: {
      title: '{{merchantName}}: a customer withdrew their dispute',
      body: 'The dispute over {{amount}} {{asset}} is closed and the frozen money is back in your balance.',
    },
    ur: {
      title: '{{merchantName}}: ایک گاہک نے اپنا تنازع واپس لے لیا',
      body: '{{amount}} {{asset}} کا تنازع بند ہو گیا اور منجمد رقم آپ کے بیلنس میں واپس آ گئی ہے۔',
    },
  },

  // --- P6.8 disputes: to the customer ------------------------------------------------------

  'merchant.dispute_business_replied': {
    category: 'money',
    en: {
      title: '{{merchantName}} replied to your dispute',
      body: 'They responded about the {{amount}} {{asset}} payment. Open the dispute to see their reply and add anything of your own.',
    },
    ur: {
      title: '{{merchantName}} نے آپ کے تنازع کا جواب دیا',
      body: 'انہوں نے {{amount}} {{asset}} کی ادائیگی کے بارے میں جواب دیا ہے۔ ان کا جواب دیکھنے اور اپنی بات شامل کرنے کے لیے تنازع کھولیں۔',
    },
  },

  'merchant.dispute_submitted_customer': {
    category: 'money',
    en: {
      title: 'Your dispute with {{merchantName}} is being reviewed',
      body: 'They have responded about the {{amount}} {{asset}} payment, and FinFusion is now deciding. You can still add a message.',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کے تنازع کا جائزہ لیا جا رہا ہے',
      body: 'انہوں نے {{amount}} {{asset}} کی ادائیگی کے بارے میں جواب دے دیا ہے، اور اب فن فیوژن فیصلہ کر رہا ہے۔ آپ اب بھی پیغام شامل کر سکتے ہیں۔',
    },
  },

  'merchant.dispute_refunded_customer': {
    category: 'money',
    en: {
      title: 'Your dispute with {{merchantName}} was decided for you',
      body: '{{repaid}} {{asset}} is back in your wallet.',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کا تنازع آپ کے حق میں طے ہوا',
      body: '{{repaid}} {{asset}} آپ کے والیٹ میں واپس آ گئے ہیں۔',
    },
  },

  'merchant.dispute_declined_customer': {
    category: 'money',
    en: {
      title: 'Your dispute with {{merchantName}} was decided in their favour',
      body: 'After reviewing both sides, the {{amount}} {{asset}} payment stands. Open the dispute to read the decision.',
    },
    ur: {
      title: '{{merchantName}} کے ساتھ آپ کا تنازع ان کے حق میں طے ہوا',
      body: 'دونوں فریقوں کا جائزہ لینے کے بعد {{amount}} {{asset}} کی ادائیگی برقرار ہے۔ فیصلہ پڑھنے کے لیے تنازع کھولیں۔',
    },
  },

  generic: {
    category: 'general',
    en: { title: '{{title}}', body: '{{body}}' },
    ur: { title: '{{title}}', body: '{{body}}' },
  },

  // --- M07 (P7.1): the agent network -------------------------------------------------
  'agent.invited': {
    category: 'business',
    en: {
      title: 'Join {{superAgentName}} as a FinFusion agent',
      body: 'You have been invited to become an agent in their network. Open Agent in the app to fill in your shop details.',
    },
    ur: {
      title: '{{superAgentName}} کے ساتھ فن فیوژن ایجنٹ بنیں',
      body: 'آپ کو ان کے نیٹ ورک میں ایجنٹ بننے کی دعوت دی گئی ہے۔ اپنی دکان کی تفصیلات بھرنے کے لیے ایپ میں ایجنٹ کھولیں۔',
    },
  },
  'agent.approved': {
    category: 'business',
    en: {
      title: 'You are a FinFusion agent',
      body: '{{businessName}} is approved as a {{kind}}. Your agent code is {{agentCode}}. Top up your float to start serving customers.',
    },
    ur: {
      title: 'آپ فن فیوژن ایجنٹ بن گئے',
      body: '{{businessName}} بطور {{kind}} منظور ہو گیا۔ آپ کا ایجنٹ کوڈ {{agentCode}} ہے۔ صارفین کی خدمت شروع کرنے کے لیے اپنا فلوٹ بڑھائیں۔',
    },
  },
  'agent.rejected': {
    category: 'business',
    en: { title: 'Your agent application was not approved', body: '{{note}}' },
    ur: { title: 'آپ کی ایجنٹ درخواست منظور نہیں ہوئی', body: '{{note}}' },
  },
  'agent.suspended': {
    category: 'business',
    en: { title: 'Your agent account is suspended', body: 'You cannot serve customers until it is reinstated. {{note}}' },
    ur: { title: 'آپ کا ایجنٹ اکاؤنٹ معطل ہے', body: 'بحالی تک آپ صارفین کی خدمت نہیں کر سکتے۔ {{note}}' },
  },
  'agent.reinstated': {
    category: 'business',
    en: { title: 'Your agent account is active again', body: 'You can serve customers with code {{agentCode}} again.' },
    ur: { title: 'آپ کا ایجنٹ اکاؤنٹ دوبارہ فعال ہے', body: 'آپ کوڈ {{agentCode}} کے ساتھ دوبارہ صارفین کی خدمت کر سکتے ہیں۔' },
  },
  'agent.float_received': {
    category: 'money',
    en: { title: 'Rs {{amount}} float from {{superAgentName}}', body: 'Your super-agent added Rs {{amount}} to your float.' },
    ur: { title: '{{superAgentName}} سے {{amount}} روپے فلوٹ', body: 'آپ کے سپر ایجنٹ نے آپ کے فلوٹ میں {{amount}} روپے شامل کیے۔' },
  },
  'agent.float_recalled': {
    category: 'money',
    en: { title: 'Rs {{amount}} float recalled', body: '{{superAgentName}} took Rs {{amount}} back from your float.' },
    ur: { title: '{{amount}} روپے فلوٹ واپس لیا گیا', body: '{{superAgentName}} نے آپ کے فلوٹ سے {{amount}} روپے واپس لے لیے۔' },
  },

  // --- M07 (P7.2): cash at an agent ---------------------------------------------------
  /*
   * The customer's one-time code. Unlike a voucher, a code here is worthless on
   * its own: it is bound to one operation at one agent for five minutes and
   * five tries, and the customer has to read it aloud to that agent for it to
   * do anything. The inbox is how a sandbox phone receives it (security.otp is
   * the same shape); category `security`, so it cannot be muted away.
   */
  'agent.cashin_code': {
    category: 'security',
    en: {
      title: 'Code {{code}} for your Rs {{amount}} cash-in',
      body: '{{agentName}} ({{agentCode}}) is adding Rs {{amount}} to your wallet. Give this code only to the agent in front of you: {{code}}. It expires in {{minutes}} minutes.',
    },
    ur: {
      title: 'آپ کے {{amount}} روپے کیش اِن کا کوڈ {{code}}',
      body: '{{agentName}} ({{agentCode}}) آپ کے والٹ میں {{amount}} روپے جمع کر رہا ہے۔ یہ کوڈ صرف اپنے سامنے موجود ایجنٹ کو بتائیں: {{code}}۔ یہ {{minutes}} منٹ میں ختم ہو جائے گا۔',
    },
  },
  'agent.cashout_code': {
    category: 'security',
    en: {
      title: 'Code {{code}} for your Rs {{amount}} cash-out',
      body: '{{agentName}} ({{agentCode}}) will hand you Rs {{amount}} in cash. Rs {{total}} will leave your wallet, including a Rs {{fee}} fee. Give this code only to the agent in front of you: {{code}}. It expires in {{minutes}} minutes.',
    },
    ur: {
      title: 'آپ کے {{amount}} روپے کیش آؤٹ کا کوڈ {{code}}',
      body: '{{agentName}} ({{agentCode}}) آپ کو {{amount}} روپے نقد دے گا۔ آپ کے والٹ سے {{total}} روپے کٹیں گے، جن میں {{fee}} روپے فیس شامل ہے۔ یہ کوڈ صرف اپنے سامنے موجود ایجنٹ کو بتائیں: {{code}}۔ یہ {{minutes}} منٹ میں ختم ہو جائے گا۔',
    },
  },
  'agent.cashin_received': {
    category: 'money',
    en: { title: 'Rs {{amount}} added at {{agentName}}', body: 'Your cash-in at agent {{agentCode}} is in your wallet.' },
    ur: { title: '{{agentName}} پر {{amount}} روپے جمع ہو گئے', body: 'ایجنٹ {{agentCode}} پر آپ کا کیش اِن آپ کے والٹ میں آ گیا ہے۔' },
  },
  'agent.cashout_paid': {
    category: 'money',
    en: { title: 'Rs {{amount}} cash-out at {{agentName}}', body: 'Rs {{amount}} in cash and a Rs {{fee}} fee left your wallet at agent {{agentCode}}.' },
    ur: { title: '{{agentName}} پر {{amount}} روپے کیش آؤٹ', body: 'ایجنٹ {{agentCode}} پر آپ کے والٹ سے {{amount}} روپے نقد اور {{fee}} روپے فیس کٹی۔' },
  },
  // --- M07 (P7.3): rewards -----------------------------------------------------------
  'cashback.granted': {
    category: 'money',
    en: { title: 'Rs {{amount}} cashback', body: '{{campaignName}}: Rs {{amount}} back on your Rs {{basis}} payment. It is in your wallet.' },
    ur: { title: '{{amount}} روپے کیش بیک', body: '{{campaignName}}: آپ کی {{basis}} روپے کی ادائیگی پر {{amount}} روپے واپس۔ یہ آپ کے والٹ میں ہیں۔' },
  },
  'referral.inviter_rewarded': {
    category: 'money',
    en: { title: 'Rs {{inviterAmount}} for inviting a friend', body: 'Your friend joined and made their first payment. Rs {{inviterAmount}} is in your wallet.' },
    ur: { title: 'دوست کو مدعو کرنے پر {{inviterAmount}} روپے', body: 'آپ کا دوست شامل ہو گیا اور پہلی ادائیگی کر دی۔ {{inviterAmount}} روپے آپ کے والٹ میں ہیں۔' },
  },
  'referral.invitee_rewarded': {
    category: 'money',
    en: { title: 'Rs {{inviteeAmount}} welcome bonus', body: 'Thanks for joining with a friend’s code. Rs {{inviteeAmount}} is in your wallet.' },
    ur: { title: '{{inviteeAmount}} روپے خوش آمدید بونس', body: 'دوست کے کوڈ سے شامل ہونے کا شکریہ۔ {{inviteeAmount}} روپے آپ کے والٹ میں ہیں۔' },
  },
  // --- M07 (P7.5): nano-loans -----------------------------------------------------------
  'loan.disbursed': {
    category: 'money',
    en: { title: 'Rs {{principal}} loan in your wallet', body: 'Repay Rs {{total}} in two installments; the first, Rs {{firstInstallment}}, is due {{firstDueText}} (Pakistan time).' },
    ur: { title: '{{principal}} روپے کا قرض آپ کے والٹ میں', body: 'دو قسطوں میں {{total}} روپے واپس کریں؛ پہلی قسط {{firstInstallment}} روپے، {{firstDueText}} کو واجب ہے۔' },
  },
  'loan.repaid': {
    category: 'money',
    en: { title: 'Rs {{amount}} loan repayment received', body: 'Thank you. Rs {{remaining}} is left on your loan.' },
    ur: { title: 'قرض کی {{amount}} روپے ادائیگی موصول', body: 'شکریہ۔ آپ کے قرض پر {{remaining}} روپے باقی ہیں۔' },
  },
  'loan.closed': {
    category: 'money',
    en: { title: 'Your loan is fully repaid', body: 'The last Rs {{amount}} is paid. You can borrow again when you need to.' },
    ur: { title: 'آپ کا قرض مکمل ادا ہو گیا', body: 'آخری {{amount}} روپے ادا ہو گئے۔ ضرورت ہو تو آپ دوبارہ قرض لے سکتے ہیں۔' },
  },
  'loan.defaulted': {
    category: 'money',
    en: { title: 'Your loan is in default', body: 'Rs {{owed}} is still owed. You cannot borrow again until it is repaid; you can still repay it in the app.' },
    ur: { title: 'آپ کا قرض نادہندگی میں ہے', body: 'ابھی {{owed}} روپے واجب الادا ہیں۔ ادائیگی تک آپ دوبارہ قرض نہیں لے سکتے؛ آپ ایپ میں اب بھی ادائیگی کر سکتے ہیں۔' },
  },
  'agent.settled': {
    category: 'business',
    en: { title: 'Rs {{total}} settled to your wallet', body: 'Commission Rs {{commission}} and float Rs {{float}} from agent {{agentCode}} are in your wallet.' },
    ur: { title: '{{total}} روپے آپ کے والٹ میں منتقل', body: 'ایجنٹ {{agentCode}} سے {{commission}} روپے کمیشن اور {{float}} روپے فلوٹ آپ کے والٹ میں آ گئے۔' },
  },
};

function interpolate(s: string, vars: Record<string, string>): string {
  return s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
}

/**
 * Why a charge failed, in the reader's language (P6.11).
 *
 * A subscription's failure notice carries `{{reason}}` — until P6.11 the
 * payment's own message, which is English, inside an Urdu sentence. The event
 * now carries the failure's stable code beside it (`reasonCode`), and a code
 * listed here is shown in the reader's language; any other keeps the service's
 * words, which are better than a vague translation. The codes are the ones a
 * charge on a saved method can fail with (`acquiring.service.ts` `fail(...)` and
 * the card network's decline codes), each ending in a full stop because the
 * templates continue after it.
 */
export const REASON_TEXT: Record<string, Record<Locale, string>> = {
  insufficient_funds: { en: 'There was not enough in the wallet.', ur: 'والیٹ میں کافی رقم نہیں تھی۔' },
  card_declined: { en: 'The card was declined.', ur: 'کارڈ مسترد ہو گیا۔' },
  card_frozen: { en: 'The card is frozen.', ur: 'کارڈ منجمد ہے۔' },
  card_expired: { en: 'The card has expired.', ur: 'کارڈ کی میعاد ختم ہو چکی ہے۔' },
  channel_blocked: { en: 'The card is switched off for online payments.', ur: 'کارڈ آن لائن ادائیگیوں کے لیے بند ہے۔' },
  mcc_blocked: { en: 'The card is set not to pay this kind of business.', ur: 'کارڈ اس قسم کے کاروبار کو ادائیگی نہ کرنے پر مقرر ہے۔' },
  wrong_currency: { en: 'The card is in a different currency.', ur: 'کارڈ کسی اور کرنسی میں ہے۔' },
  mandate_revoked: { en: 'You stopped this business charging that method.', ur: 'آپ نے اس کاروبار کو اس طریقے سے رقم لینے سے روک دیا تھا۔' },
  no_payment_method: { en: 'There is no saved way to pay.', ur: 'ادائیگی کا کوئی محفوظ طریقہ موجود نہیں۔' },
  service_unavailable: { en: 'Payments were not available at the time.', ur: 'اس وقت ادائیگیاں دستیاب نہیں تھیں۔' },
  card_network_unavailable: { en: 'The card network did not answer.', ur: 'کارڈ نیٹ ورک نے جواب نہیں دیا۔' },
};

export function render(
  key: string,
  locale: Locale,
  vars: Record<string, string>,
): { category: string; title: string; body: string } {
  const tpl = TEMPLATES[key] ?? TEMPLATES.generic;
  const loc = tpl[locale] ?? tpl.en;
  const known = vars.reasonCode ? REASON_TEXT[vars.reasonCode] : undefined;
  const filled = known ? { ...vars, reason: known[locale] ?? known.en } : vars;
  return {
    category: tpl.category,
    title: interpolate(loc.title, filled),
    body: interpolate(loc.body, filled),
  };
}
