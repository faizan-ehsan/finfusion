/**
 * Generates the mobile app's payment models from the payments service's own
 * TypeScript view interfaces.
 *
 *   node scripts/gen-dart-models.mjs
 *
 * ## Why this exists
 *
 * P3.9 shipped eleven client/server contract breaks in the web app. Every one
 * was the same mistake: a client type written from intuition rather than from
 * the DTO. `/links` returns `linkId`; the client declared `id`. `/transfers`
 * returns a nested `beneficiary`; the client declared `beneficiaryIban`.
 * TypeScript then checked every consumer perfectly against a shape the server
 * never sends, and the service tests posted the correct shape directly, so
 * neither side ever compared the two.
 *
 * Dart would not have caught any of them either. Hand-writing the same models a
 * second time, in a second language, is asking for the same eleven bugs.
 *
 * So the models are derived. `services/payments/src/**` is the single source of
 * truth, and `apps/mobile/lib/core/payments_models.dart` is output — regenerate
 * it, never edit it.
 *
 * ## Why a regex and not a TypeScript parser
 *
 * No dependency can currently be installed in this repo (a pnpm/Windows
 * junction bug), so `typescript` as a library is not available. The interfaces
 * being read are deliberately plain — flat fields, unions with `null`, one level
 * of nested object literal — and the generator *refuses* anything it does not
 * fully understand rather than guessing. A model that silently drops a field it
 * could not parse would reintroduce exactly the bug this exists to prevent.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * One generated file per service.
 *
 * Originally there was one output and one hard-coded source tree, because there
 * was one service worth generating from. M05 added a second (card-issuing), and
 * appending its models to `payments_models.dart` would have been a file named
 * after one service holding the shapes of two — which is the kind of small lie
 * that makes the next person hand-write a model rather than look for it.
 *
 * `roots` are the directories `resolveAlias` searches when an interface names a
 * type alias it does not declare. Scoped per bundle: a `Channel` in the card
 * service and a `Channel` in payments would otherwise resolve to whichever the
 * walker reached first.
 */
const BUNDLES = [];

/** Which interface to pull from which file, and what to call it in Dart. */
const SOURCES = [
  ['services/payments/src/activity/activity.service.ts', 'ActivityParty', 'ActivityParty'],
  ['services/payments/src/activity/activity.service.ts', 'ActivityItem', 'ActivityItem'],
  ['services/payments/src/directory/directory.service.ts', 'Counterparty', 'Counterparty'],
  ['services/payments/src/transfers/transfers.service.ts', 'TransferView', 'Transfer'],
  // Phase 0–7 audit: the schedule's rule, so the app can phrase it in Urdu
  // instead of printing the server's English `summary`.
  ['services/payments/src/schedules/recurrence.ts', 'Recurrence', 'ScheduleRule'],
  ['services/payments/src/schedules/schedules.service.ts', 'ScheduleView', 'Schedule'],
  ['services/payments/src/requests/requests.service.ts', 'RequestItemView', 'RequestItem'],
  ['services/payments/src/requests/requests.service.ts', 'RequestView', 'MoneyRequest'],
  ['services/payments/src/links/links.service.ts', 'PublicLinkView', 'PublicLink'],
  ['services/payments/src/links/links.service.ts', 'OwnerLinkView', 'PaymentLink'],
  ['services/payments/src/p2p/p2p.service.ts', 'PaymentView', 'Payment'],

  // --- M04, added in P4.11 ---------------------------------------------------
  //
  // The web client hand-wrote these same shapes and got four of them wrong:
  // `AutopayRule` invented `cap`/`enabled`/`paused`, `RejectedRow` invented
  // `recipient`/`amount`, `Pocket` was nearly right, and the 422 detail shape
  // was a third thing again. Each survived typechecking because a hand-written
  // type is only ever checked against itself, and each was found by running the
  // thing rather than by reading it.
  //
  // Generating the Dart is the reason the mobile app cannot repeat that. These
  // entries are the nine screens' data, in the order the screens doc lists them.
  ['services/payments/src/bills/bills.service.ts', 'BillerView', 'Biller'],
  ['services/payments/src/bills/bills.service.ts', 'SavedBillerView', 'SavedBiller'],
  ['services/payments/src/bills/bills.service.ts', 'BillView', 'Bill'],
  // The *views*, not `operator.gateway.ts`'s internal `Operator`/`Bundle` —
  // those carry `bigint` minor units the client never sees. The generator
  // refused them, which is how the missing view types were noticed.
  ['services/payments/src/topups/topups.service.ts', 'OperatorView', 'Operator'],
  ['services/payments/src/topups/topups.service.ts', 'BundleView', 'Bundle'],
  ['services/payments/src/topups/topups.service.ts', 'TopupView', 'Topup'],
  // Views again, not the gateway's `Corridor` — that one holds `flatFeeMinor`
  // as a bigint and the pricing engine's flags.
  [
    'services/payments/src/remittance/remittance.service.ts',
    'CorridorDeliveryView',
    'CorridorDelivery',
  ],
  ['services/payments/src/remittance/remittance.service.ts', 'CorridorView', 'Corridor'],
  ['services/payments/src/remittance/remittance.service.ts', 'QuoteOption', 'QuoteOption'],
  ['services/payments/src/remittance/remittance.service.ts', 'RemittanceView', 'Remittance'],
  ['services/payments/src/savings/savings.service.ts', 'PocketView', 'Pocket'],
  ['services/payments/src/insights/insights.service.ts', 'CategoryView', 'SpendCategory'],
  ['services/payments/src/insights/insights.service.ts', 'SpendView', 'SpendView'],
  ['services/payments/src/insights/insights.service.ts', 'CashflowMonth', 'CashflowMonth'],
  ['services/payments/src/insights/insights.service.ts', 'TransactionView', 'CategorisedTx'],
  ['services/payments/src/insights/insights.service.ts', 'BudgetView', 'Budget'],
];

/**
 * The card service's shapes, for mobile screens 34-39 (M05).
 *
 * These interfaces did not exist before this entry did. `detail()`,
 * `simulatedMerchants()`, `liveOrder()` and `authorize()` all returned object
 * literals and let TypeScript infer the type, which is readable inside the
 * service and invisible outside it — so this generator had nothing to read, and
 * the mobile app would have had to hand-write the shapes exactly as the web
 * client did in P3.9.
 *
 * Declaring them paid for itself before a single line of Dart existed.
 * Annotating the methods with the new interfaces produced two compile errors on
 * the first run: the draft had written the authorization status set as
 * `refunded | charged_back` (the schema's enum has neither; a refund leaves the
 * authorization `captured`, and the state it reaches is `reversed`) and the
 * physical-order status as `placed` (it is `ordered`). Both were written from
 * the lifecycle P05 describes rather than from the database, which is the same
 * mistake in the same place as every contract break this generator exists to
 * prevent — caught this time in the service, by the service.
 */
const CARD_SOURCES = [
  ['services/card-issuing/src/cards/cards.service.ts', 'CardView', 'Card'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardControlsView', 'CardControls'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardLimitView', 'CardLimit'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardUsageView', 'CardUsage'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardTransactionView', 'CardTransaction'],
  ['services/card-issuing/src/cards/cards.service.ts', 'PhysicalOrderView', 'PhysicalOrder'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardDetailView', 'CardDetail'],
  ['services/card-issuing/src/cards/cards.service.ts', 'SimMerchantView', 'SimMerchant'],
  // P5.11: wallets and the transaction detail screen.
  ['services/card-issuing/src/wallet/wallet-tokens.service.ts', 'WalletTokenView', 'WalletToken'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardCaptureView', 'CardCapture'],
  ['services/card-issuing/src/cards/cards.service.ts', 'CardTimelineEntryView', 'CardTimelineEntry'],
  [
    'services/card-issuing/src/cards/cards.service.ts',
    'CardTransactionDetailView',
    'CardTransactionDetail',
  ],
  [
    'services/card-issuing/src/authorizations/authorizations.service.ts',
    'AuthorizationResultView',
    'AuthorizationResult',
  ],
];

/**
 * The merchant service's shapes, as a *customer* reads them (P6.11): paying a
 * checkout, a payment link or counter QR, an invoice and a subscription offer;
 * the subscriptions they pay; their payments to businesses and their disputes.
 *
 * Declared for this purpose in `services/merchant/src/customer/customer-views.ts`
 * — the same move P5.9 made in the card service, where the views were object
 * literals and there was nothing to generate from. Each interface there is
 * checked by `tsc` against the function that produces it, so the Dart below is
 * derived from a contract the service is held to, not from a description of it.
 *
 * Every nested object is a named interface with its own entry, so the Dart
 * class names are chosen here rather than taken from field names — a `card`
 * field would otherwise emit a `Card` class, and `card_models.dart` already has
 * one that a screen importing both would trip over.
 */
const CUSTOMER_VIEWS = 'services/merchant/src/customer/customer-views.ts';
const MERCHANT_SOURCES = [
  [CUSTOMER_VIEWS, 'BusinessBrandView', 'BusinessBrand'],
  [CUSTOMER_VIEWS, 'BusinessRefView', 'BusinessRef'],
  [CUSTOMER_VIEWS, 'FailureView', 'PaymentFailure'],
  [CUSTOMER_VIEWS, 'CheckoutLineItemView', 'CheckoutLineItem'],
  [CUSTOMER_VIEWS, 'AttemptCardView', 'AttemptCard'],
  [CUSTOMER_VIEWS, 'CheckoutAttemptView', 'CheckoutAttempt'],
  [CUSTOMER_VIEWS, 'CheckoutNextActionView', 'CheckoutNextAction'],
  [CUSTOMER_VIEWS, 'CheckoutSessionView', 'CheckoutSession'],
  [CUSTOMER_VIEWS, 'CheckoutSessionRefView', 'CheckoutSessionRef'],
  [CUSTOMER_VIEWS, 'CheckoutPayResultView', 'CheckoutPayResult'],
  [CUSTOMER_VIEWS, 'OpenedCheckoutView', 'OpenedCheckout'],
  [CUSTOMER_VIEWS, 'OpenedCheckoutForView', 'OpenedCheckoutFor'],
  [CUSTOMER_VIEWS, 'BusinessLinkView', 'BusinessLink'],
  [CUSTOMER_VIEWS, 'InvoiceLineView', 'InvoiceLine'],
  [CUSTOMER_VIEWS, 'InvoiceBillToView', 'InvoiceBillTo'],
  [CUSTOMER_VIEWS, 'InvoicePaymentView', 'InvoicePayment'],
  [CUSTOMER_VIEWS, 'BusinessInvoiceView', 'BusinessInvoice'],
  [CUSTOMER_VIEWS, 'UpcomingChargeView', 'UpcomingCharge'],
  [CUSTOMER_VIEWS, 'DunningView', 'Dunning'],
  [CUSTOMER_VIEWS, 'OfferPlanView', 'OfferPlan'],
  [CUSTOMER_VIEWS, 'SubscriptionOfferView', 'SubscriptionOffer'],
  [CUSTOMER_VIEWS, 'MyPlanView', 'MyPlan'],
  [CUSTOMER_VIEWS, 'MySubscriptionView', 'MySubscription'],
  [CUSTOMER_VIEWS, 'SavedCardView', 'SavedCard'],
  [CUSTOMER_VIEWS, 'SavedMethodView', 'SavedMethod'],
  [CUSTOMER_VIEWS, 'MySubscriptionDetailView', 'MySubscriptionDetail'],
  [CUSTOMER_VIEWS, 'SavedWithBusinessView', 'SavedWithBusiness'],
  [CUSTOMER_VIEWS, 'PaymentDisputeRefView', 'PaymentDisputeRef'],
  [CUSTOMER_VIEWS, 'PaidCardView', 'PaidCard'],
  [CUSTOMER_VIEWS, 'CustomerPaymentView', 'BusinessPayment'],
  [CUSTOMER_VIEWS, 'CustomerDisputeView', 'CustomerDispute'],
  [CUSTOMER_VIEWS, 'DisputeFileView', 'DisputeFile'],
  [CUSTOMER_VIEWS, 'DisputeStateChangeView', 'DisputeStateChange'],
  [CUSTOMER_VIEWS, 'DisputeItemView', 'DisputeItem'],
  [CUSTOMER_VIEWS, 'DisputedPaymentView', 'DisputedPayment'],
  [CUSTOMER_VIEWS, 'CustomerDisputeDetailView', 'CustomerDisputeDetail'],
];

/** Interfaces that `extends` another — the parent's fields are prepended. */
/**
 * Interfaces that `extends` another — the parent's fields are prepended.
 *
 * A bare string means the parent is in the same file. A `[file, name]` pair
 * means it is elsewhere: `BillerView` lives in `bills.service.ts` and extends
 * the `Biller` declared by `biller.gateway.ts`.
 *
 * An interface that extends something not listed here is an error, not a
 * silently truncated class — see the loop below.
 */
const EXTENDS = {
  OwnerLinkView: 'PublicLinkView',
  // P6.11, the merchant service's customer views.
  MySubscriptionDetailView: 'MySubscriptionView',
  CustomerDisputeDetailView: 'CustomerDisputeView',
  SavedWithBusinessView: 'SavedMethodView',
  BillerView: ['services/payments/src/bills/biller.gateway.ts', 'Biller'],
  // P7.7, the engagement service's wire views.
  CashOpWire: 'AgentTxWire',
  SettlementRowWire: 'AgentTxWire',
};

// --- Reading the TypeScript ---------------------------------------------------

/** The name an interface extends, or null. Whitespace-tolerant. */
function extendsOf(source, name) {
  const m = new RegExp(`export\\s+interface\\s+${name}\\s+extends\\s+([\\w.]+)`).exec(source);
  return m ? m[1] : null;
}

function bodyOf(source, name) {
  // Braces are counted rather than matched with a regex: an interface here
  // contains nested object literals, and `[^}]*` would stop at the first one.
  const start = source.indexOf(`export interface ${name}`);
  if (start === -1) throw new Error(`interface ${name} not found`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`interface ${name} is not closed`);
}

/** Strips comments but keeps the last doc comment for each field. */
function fieldsOf(body) {
  const fields = [];
  let doc = null;

  // Split on top-level semicolons only, so a nested `{ a: string; b: string }`
  // stays with its field.
  /*
   * Split on `;`, but not one inside a comment.
   *
   * A doc comment is allowed to contain a semicolon — "Wallet is minutes; bank
   * is hours" is ordinary prose — and splitting there tears the comment in half
   * and leaves a fragment that parses as no field at all. The generator then
   * refused a `DeliveryOption` it understands perfectly, which is the right
   * failure but the wrong cause.
   *
   * Comments are still stripped afterwards for the type; this pass only decides
   * where one field ends and the next begins.
   */
  const parts = [];
  let depth = 0;
  let buf = '';
  let inBlock = false;
  let inLine = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const next = body[i + 1];

    if (!inBlock && !inLine && ch === '/' && next === '*') inBlock = true;
    else if (inBlock && ch === '*' && next === '/') {
      inBlock = false;
      buf += ch;
      continue;
    } else if (!inBlock && !inLine && ch === '/' && next === '/') inLine = true;
    else if (inLine && ch === '\n') inLine = false;

    if (!inBlock && !inLine) {
      if (ch === '{') depth++;
      if (ch === '}') depth--;
      if (ch === ';' && depth === 0) {
        parts.push(buf);
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf);

  for (const raw of parts) {
    const docMatch = [...raw.matchAll(/\/\*\*([\s\S]*?)\*\//g)].pop();
    doc = docMatch
      ? docMatch[1]
          .split('\n')
          .map((l) => l.replace(/^\s*\*?\s?/, '').trimEnd())
          .filter(Boolean)
          .join(' ')
      : null;

    /*
     * Every block comment goes, not only doc comments.
     *
     * This used to strip the two-star form and nothing else, which held for as
     * long as the interfaces it read used doc comments exclusively.
     * `CardTransactionView` carries an ordinary one-star note about which status
     * strings are real, and the generator handed the whole comment plus the
     * field to the field regex and refused it — reporting `cannot parse field:`
     * followed by nine lines of prose, which is a confusing way to say "I do not
     * strip ordinary comments".
     *
     * The doc-comment extraction above is deliberately NOT widened: a two-star
     * comment becomes Dart documentation and a one-star comment does not, which
     * is the distinction the two forms already carry in TypeScript.
     */
    const cleaned = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
      .trim();
    if (!cleaned) continue;

    const m = /^(\w+)(\??)\s*:\s*([\s\S]+)$/.exec(cleaned);
    if (!m) throw new Error(`cannot parse field: ${cleaned}`);
    fields.push({ name: m[1], optional: m[2] === '?', type: m[3].trim(), doc });
  }
  return fields;
}

// --- Mapping to Dart ----------------------------------------------------------

/** Splits `A | B` on top-level pipes only, ignoring those inside `{}` or `<>`. */
function splitTopLevelUnion(type) {
  const parts = [];
  let depth = 0;
  let buf = '';
  for (const ch of type) {
    if (ch === '{' || ch === '<' || ch === '[') depth++;
    else if (ch === '}' || ch === '>' || ch === ']') depth--;
    if (ch === '|' && depth === 0) {
      parts.push(buf.trim());
      buf = '';
    } else buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

/**
 * Resolves `export type X = ...` one level, so a named alias is mapped by what
 * it *is* rather than emitted as a Dart class that does not exist.
 *
 * The services use these for closed sets — `type Rail = 'instant' | 'wire'`,
 * `type ActivityKind = 'payment' | 'transfer' | 'link_payment'`. Without this
 * the generator produced `final Rail rail;` and `dart analyze` rejected six
 * classes, which is the check doing its job.
 */
function resolveAlias(source, name) {
  const pattern = new RegExp(`export type ${name}\\s*=\\s*([^;]+);`);
  const here = pattern.exec(withoutComments(source));
  if (here) return here[1].trim();

  // Not in this file — several of these live in the module that owns the
  // concept and are imported (`Rail` in bankrail, `TransferStatus` beside the
  // state machine). Searching the service is still resolving a real definition
  // rather than guessing at one.
  for (const file of allServiceFiles()) {
    const m = pattern.exec(withoutComments(readFileSync(file, 'utf8')));
    if (m) return m[1].trim();
  }
  return null;
}

/**
 * The source with its comments removed, for reading a type alias.
 *
 * `ActivityKind` gained a doc comment on each of its newer members in Phase 6
 * (`merchant_payment`, `merchant_withdrawal`, the card kinds), and one of those
 * comments has a semicolon in it. The alias regex stops at the first `;`, so it
 * read the union up to the middle of a sentence, and the generator refused it —
 * correctly, but nobody had run it since, so `payments_models.dart` could have
 * drifted without a word. Found when P6.11 added the merchant bundle and ran
 * the generator for the first time in the phase.
 */
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * The source tree the current bundle resolves aliases against, and its models.
 *
 * Module-level rather than threaded through every call because `mapType` is
 * recursive and already takes four arguments. Set once per bundle by the
 * generation loop; nothing else writes them.
 */
let CURRENT_ROOTS = [];
/** Which service the bundle being emitted comes from — named in every class header. */
let CURRENT_SERVICE = 'payments';
let CURRENT_MODELS = [];

const _filesByRoot = new Map();
function allServiceFiles() {
  const key = CURRENT_ROOTS.join('|');
  const cached = _filesByRoot.get(key);
  if (cached) return cached;

  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts')) files.push(p);
    }
  };
  for (const root of CURRENT_ROOTS) walk(join(ROOT, root));
  _filesByRoot.set(key, files);
  return files;
}

/** Returns `{ dart, nullable, parse }` for a TypeScript type expression. */
function mapType(ts, fieldName, source) {
  /*
   * `readonly` is a TypeScript-only promise about mutation. Dart has `final`
   * fields on every generated model already, so the modifier carries no
   * information across the boundary and is dropped rather than refused —
   * `RemittanceView.stages` is `readonly string[]`, and it is exactly the list
   * mobile screen 33 renders as its corridor-specific timeline.
   */
  let type = ts.trim().replace(/^readonly\s+/, '');
  let nullable = false;

  // `A | null` and `A | undefined` — nullable. Unions of string literals are a
  // closed set of strings, which Dart models as a plain String.
  //
  // Split at the *top level only*. `{ bank: string | null }` and
  // `Array<{ reason: string | null }>` both contain a `|` belonging to an inner
  // field, and a plain `.split('|')` tears them in half — which is what the
  // first two versions of this did, once for `beneficiary` and once for
  // `timeline`. Both times the generator refused rather than emitting something
  // wrong, which is the behaviour that matters.
  /*
   * Trimmed, and empties dropped.
   *
   * A union written across several lines starts with a leading `|`:
   *
   *     kind:
   *       | 'payment'
   *       | 'transfer'
   *
   * which splits to `['', "'payment'", "'transfer'"]`. The empty first part
   * failed the string-literal test below, so the generator refused a union it
   * understands perfectly well — the M04 views use this formatting throughout
   * because their unions are longer than a line.
   */
  const parts = splitTopLevelUnion(type)
    .map((p) => p.trim())
    .filter((p) => p !== '');
  const nonNull = parts.filter((p) => p !== 'null' && p !== 'undefined');
  if (nonNull.length !== parts.length) nullable = true;

  if (nonNull.every((p) => /^'[^']*'$/.test(p))) {
    return { dart: 'String', nullable, parse: (j) => `${j} as String` };
  }
  if (nonNull.length !== 1) throw new Error(`unsupported union on ${fieldName}: ${ts}`);
  type = nonNull[0];

  // Array of a nested object literal, or of a named type.
  const arr = /^Array<([\s\S]+)>$|^([\w<>]+)\[\]$/.exec(type);
  if (arr) {
    const inner = (arr[1] ?? arr[2]).trim();
    const el = mapType(inner, fieldName, source);
    return {
      dart: `List<${el.dart}>`,
      nullable,
      parse: (j) => `(${j} as List<dynamic>).map((e) => ${el.parse('e')}).toList()`,
      // Carried up from the element. Without this the companion class for
      // `Array<{...}>` was never emitted and `List<Timeline>` referenced a type
      // that did not exist — the analyzer caught it, but only because the
      // generated file is compiled rather than trusted.
      ...(el.inline ? { inline: el.inline, inlineName: el.dart } : {}),
    };
  }

  // Inline object literal → a generated companion class named for its field.
  if (type.startsWith('{')) {
    const cls = cap(fieldName.replace(/\[\]$/, ''));
    return {
      dart: cls,
      nullable,
      parse: (j) => `${cls}.fromJson(${j} as Map<String, dynamic>)`,
      inline: type,
    };
  }

  switch (type) {
    case 'string':
      return { dart: 'String', nullable, parse: (j) => `${j} as String` };
    case 'number':
      // `num` then `.toInt()`: JSON numbers arrive as int or double depending on
      // the platform, and a bare `as int` throws on Flutter web for `3.0`.
      return { dart: 'int', nullable, parse: (j) => `(${j} as num).toInt()` };
    case 'boolean':
      return { dart: 'bool', nullable, parse: (j) => `${j} as bool` };
    default: {
      /*
       * `Record<string, string>` → `Map<String, String>`.
       *
       * Used by the biller and operator gateways to publish their simulation
       * triggers: an open-ended set of `NAME -> reference suffix` pairs that the
       * admin screen renders and a tester copies. It is genuinely a dictionary
       * rather than a shape, so a generated class would be wrong — but refusing
       * it outright would have meant hand-writing the one model that carries
       * the failure-path controls.
       *
       * Only the string-to-string form is accepted. Anything else still throws,
       * because a `Record<string, unknown>` is a shape nobody has pinned down
       * and guessing at it is what this generator exists to avoid.
       */
      if (/^Record<\s*string\s*,\s*string\s*>$/.test(type)) {
        return {
          dart: 'Map<String, String>',
          nullable,
          parse: (j) => `(${j} as Map<String, dynamic>).map((k, v) => MapEntry(k, v as String))`,
        };
      }
      // A named type from another interface in the set.
      const mapped = CURRENT_MODELS.find(([, tsName]) => tsName === type);
      if (mapped) {
        const cls = mapped[2];
        return { dart: cls, nullable, parse: (j) => `${cls}.fromJson(${j} as Map<String, dynamic>)` };
      }
      // Otherwise a local alias — resolve it and map what it actually is.
      const alias = source ? resolveAlias(source, type) : null;
      if (alias) {
        const resolved = mapType(alias, fieldName, source);
        return { ...resolved, nullable: nullable || resolved.nullable };
      }
      throw new Error(
        `unknown type on ${fieldName}: ${type} — add it to SOURCES or export a type alias for it`,
      );
    }
  }
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * Points a mapped inline field at the class name actually emitted for it.
 *
 * `mapType` names an inline class after its field before anything knows whether
 * that name is free, so the decision to rename belongs to the emitter — and the
 * `dart` type *and* the `parse` expression both have to move together. Rewriting
 * only the type is how you get a field declared `RemittanceStage` and decoded by
 * `Timeline.fromJson`, which compiles and is wrong.
 */
function retarget(mapped, name) {
  const isList = mapped.inlineName !== undefined;
  return isList
    ? {
        dart: `List<${name}>`,
        inlineName: name,
        parse: (j) =>
          `(${j} as List<dynamic>).map((e) => ${name}.fromJson(e as Map<String, dynamic>)).toList()`,
      }
    : {
        dart: name,
        parse: (j) => `${name}.fromJson(${j} as Map<String, dynamic>)`,
      };
}

/**
 * Dart reserved words that cannot be used as an identifier.
 *
 * `CashflowMonth` has `in` and `out` — the natural names for money arriving and
 * leaving, and `in` is reserved, so the generated class did not compile. The
 * analyzer caught it, which is the point of generating into a file that gets
 * compiled rather than trusted.
 */
const DART_RESERVED = new Set([
  'assert', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'do', 'else', 'enum', 'extends', 'false', 'final', 'finally', 'for', 'if',
  'in', 'is', 'new', 'null', 'rethrow', 'return', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'var', 'void', 'while', 'with',
]);

/**
 * Deliberate renames, one per reserved field this API actually has.
 *
 * A generic suffix would produce `classAmount` for a field named `class`, which
 * is nonsense dressed as a convention. So the rename is a decision somebody
 * made and can read, and an unlisted reserved word **throws** — the same
 * refusal this generator applies to a type it cannot parse. Adding a field
 * named `default` should make somebody choose its Dart name, not accept
 * whatever a rule produces.
 *
 * The **Dart identifier** changes; the **JSON key never does**. Renaming both
 * would silently stop reading a field the server sends.
 */
const RESERVED_RENAMES = {
  in: 'inflow',
  // `out` is *not* reserved in Dart and keeps its JSON name, so `CashflowMonth`
  // reads `inflow` beside `out`. Slightly asymmetric, and deliberately so:
  // renaming a field Dart accepts would be the generator having opinions about
  // naming rather than removing an obstacle.
};

/** The Dart identifier for a field, renamed only where it has to be. */
function ident(name) {
  if (!DART_RESERVED.has(name)) return name;
  const renamed = RESERVED_RENAMES[name];
  if (!renamed) {
    throw new Error(
      `"${name}" is a Dart reserved word and has no entry in RESERVED_RENAMES — ` +
        'choose a Dart name for it rather than letting the generator invent one',
    );
  }
  return renamed;
}

function renderClass(dartName, fields, extraClasses) {
  const lines = [];
  lines.push(`/// Generated from the ${CURRENT_SERVICE} service. Do not edit — see`);
  lines.push(`/// \`scripts/gen-dart-models.mjs\`.`);
  lines.push(`class ${dartName} {`);
  lines.push(`  const ${dartName}({`);
  for (const f of fields) {
    lines.push(`    ${f.mapped.nullable || f.optional ? '' : 'required '}this.${ident(f.name)},`);
  }
  lines.push(`  });`);
  lines.push('');

  for (const f of fields) {
    if (f.doc) lines.push(`  /// ${f.doc}`);
    // A renamed field says so, so nobody hunts for `in` in the Dart and
    // concludes the generator dropped it.
    if (ident(f.name) !== f.name) lines.push(`  /// JSON key: \`${f.name}\`.`);
    const q = f.mapped.nullable || f.optional ? '?' : '';
    lines.push(`  final ${f.mapped.dart}${q} ${ident(f.name)};`);
  }
  lines.push('');

  lines.push(`  factory ${dartName}.fromJson(Map<String, dynamic> j) => ${dartName}(`);
  for (const f of fields) {
    // The key is the *wire* name; the parameter is the Dart name.
    const key = `j['${f.name}']`;
    if (f.mapped.nullable || f.optional) {
      lines.push(`        ${ident(f.name)}: ${key} == null ? null : ${f.mapped.parse(key)},`);
    } else {
      lines.push(`        ${ident(f.name)}: ${f.mapped.parse(key)},`);
    }
  }
  lines.push(`      );`);
  lines.push(`}`);
  return [...extraClasses, lines.join('\n')].join('\n\n');
}

// --- Generate -----------------------------------------------------------------

/** The banner every generated file opens with. */
function header(service) {
  return [
    '// GENERATED FILE — DO NOT EDIT.',
    '//',
    `// Produced by \`node scripts/gen-dart-models.mjs\` from the ${service} service's`,
    '// own view interfaces. Regenerate after any change to those interfaces; do',
    '// not hand-edit, or the mobile app will drift from the API the way the web',
    '// client did in P3.9 — eleven separate field-name mismatches, none of which',
    '// a type checker could see.',
    '//',
    `// Source of truth: services/${service}/src/**`,
    '',
  ];
}

/**
 * Inline companion classes already emitted, and the shape each one was emitted
 * from. `name -> normalised TypeScript body`.
 *
 * A `Set` of names was not enough, and the way it failed is worth keeping:
 *
 * `TransferView.timeline` is `Array<{ status; reason; at }>` and
 * `RemittanceView.timeline` is `Array<{ status; stage; reason; at }>`. Both
 * inline classes are named for their field, so both wanted to be `Timeline`.
 * The generator saw the name already taken, skipped the second one, and typed
 * `RemittanceView.timeline` as `List<Timeline>` — pointing at the *transfer's*
 * class, which has no `stage`.
 *
 * That compiled. It decoded, too, because the transfer's fields are a subset of
 * the remittance's, so `verify_models.dart` passed against a real captured
 * response. The only symptom was `stage` being unreachable — and `stage` is the
 * corridor-specific name that screen 33 matches against `stages[]` to draw the
 * tracking timeline. Every step would have rendered as not-yet-reached, on a
 * screen whose entire job is saying which step you are on.
 *
 * So the rule is: same name and same shape is a genuine shared type and gets
 * reused; same name and a different shape is refused, and `INLINE_NAMES` is
 * where you say what the second one should be called.
 *
 * Reset per bundle. Two generated files are two Dart libraries, so a `Usage`
 * class in each is not a collision — and carrying the map across them would make
 * the second file silently reuse a class the first one emitted, in a file it
 * does not import.
 */
let seen = new Map();

/**
 * Explicit names for inline types whose field name collides with another.
 *
 * Keyed `<TsInterface>.<field>`. Nothing is renamed automatically — a generated
 * `Timeline2` would compile and tell a reader nothing.
 */
const INLINE_NAMES = {
  'RemittanceView.timeline': 'RemittanceStage',

  /*
   * `ScheduleView.recipient` is `{ handle; displayName }` and
   * `PaymentView.recipient` is `{ userId; displayName; tag }`. Both were
   * `Recipient`, the schedule's shape won, and `Payment.recipient` was therefore
   * decoded by a `fromJson` whose first line is `j['handle'] as String`.
   *
   * A payment response has no `handle`, so that is `null as String` — a
   * `_TypeError` on **every P2P send the mobile app makes**. It sat there
   * because screen 21 has never been run against a live response (see
   * known-gaps, "The 11 mobile Pay screens have never been seen with data"), and
   * no amount of re-reading the client would have found it: the client was fine.
   * The generator was quietly pointing two fields at one class.
   */
  'PaymentView.recipient': 'PaymentRecipient',
};

/** Whitespace-insensitive, so reformatting an interface is not a shape change. */
const normalise = (s) => s.replace(/\s+/g, ' ').trim();

/**
 * The engagement service (M07, P7.7): the agent app and the Grow tab.
 *
 * Declared for this purpose in `services/engagement/src/views/wire-views.ts`,
 * each interface held by `tsc` to the function that produces it (`Same<A, B>`,
 * both ways), so the Dart below follows the service rather than a description
 * of it. Every nested object is a named interface with its own entry.
 */
const WIRE = 'services/engagement/src/views/wire-views.ts';
const ENGAGEMENT_SOURCES = [
  [WIRE, 'AgentParentWire', 'AgentParent'],
  [WIRE, 'AgentBalancesWire', 'AgentBalances'],
  [WIRE, 'AgentDocumentWire', 'AgentDocument'],
  [WIRE, 'AgentWire', 'AgentAccount'],
  [WIRE, 'AgentMeWire', 'AgentMe'],
  [WIRE, 'AgentTxWire', 'AgentTx'],
  [WIRE, 'CashOpWire', 'CashOp'],
  [WIRE, 'CustomerLookupWire', 'CustomerLookup'],
  [WIRE, 'CountAmountWire', 'CountAmount'],
  [WIRE, 'DashboardTodayWire', 'DashboardToday'],
  [WIRE, 'DashboardAlertWire', 'DashboardAlert'],
  [WIRE, 'AgentDashboardWire', 'AgentDashboard'],
  [WIRE, 'ServedByWire', 'ServedBy'],
  [WIRE, 'CommissionWire', 'CommissionEntry'],
  [WIRE, 'CommissionBreakdownWire', 'CommissionBreakdown'],
  [WIRE, 'CommissionSummaryWire', 'CommissionSummary'],
  [WIRE, 'AgentCustomerWire', 'AgentCustomer'],
  [WIRE, 'SettlementPeriodWire', 'SettlementPeriod'],
  [WIRE, 'CashOutActivityWire', 'CashOutActivity'],
  [WIRE, 'SettlementActivityWire', 'SettlementActivity'],
  [WIRE, 'SettlementCommissionWire', 'SettlementCommission'],
  [WIRE, 'SettleableWire', 'Settleable'],
  [WIRE, 'ReconLineWire', 'ReconLine'],
  [WIRE, 'ReconciliationWire', 'Reconciliation'],
  [WIRE, 'SettlementRowWire', 'SettlementRow'],
  [WIRE, 'SettlementReportWire', 'SettlementReport'],
  [WIRE, 'ReportDayWire', 'ReportDay'],
  [WIRE, 'ReportTotalsWire', 'ReportTotals'],
  [WIRE, 'AgentReportsWire', 'AgentReports'],
  [WIRE, 'GrantCampaignWire', 'GrantCampaign'],
  [WIRE, 'GrantWire', 'RewardGrant'],
  [WIRE, 'PointsEntryWire', 'PointsEntry'],
  [WIRE, 'CampaignCardWire', 'CampaignCard'],
  [WIRE, 'HubPointsWire', 'HubPoints'],
  [WIRE, 'HubEarnedWire', 'HubEarned'],
  [WIRE, 'RewardsHubWire', 'RewardsHub'],
  [WIRE, 'RewardDayWire', 'RewardDay'],
  [WIRE, 'RewardTotalsWire', 'RewardTotals'],
  [WIRE, 'RewardsSeriesWire', 'RewardsSeries'],
  [WIRE, 'MissionRewardWire', 'MissionReward'],
  [WIRE, 'MissionWire', 'Mission'],
  [WIRE, 'ReferralTierWire', 'ReferralTier'],
  [WIRE, 'ReferralFriendWire', 'ReferralFriend'],
  [WIRE, 'ReferredByWire', 'ReferredBy'],
  [WIRE, 'ReferralOverviewWire', 'ReferralOverview'],
  [WIRE, 'StatementWire', 'StatementDoc'],
  [WIRE, 'TaxYearWire', 'TaxYear'],
  [WIRE, 'ListMetaWire', 'GrowthListMeta'],
  [WIRE, 'StatementListWire', 'StatementList'],
  [WIRE, 'InstallmentWire', 'Installment'],
  [WIRE, 'NextInstallmentWire', 'NextInstallment'],
  [WIRE, 'RepaymentWire', 'Repayment'],
  [WIRE, 'LoanWire', 'Loan'],
  [WIRE, 'ScoreFactorWire', 'ScoreFactor'],
  [WIRE, 'ExampleInstallmentWire', 'ExampleInstallment'],
  [WIRE, 'LoanExampleWire', 'LoanExample'],
  [WIRE, 'LoanOfferWire', 'LoanOffer'],
  [WIRE, 'EligibilityWire', 'Eligibility'],
];

BUNDLES.push(
  {
    service: 'payments',
    out: 'apps/mobile/lib/core/payments_models.dart',
    roots: ['services/payments/src'],
    models: SOURCES,
  },
  {
    service: 'card-issuing',
    out: 'apps/mobile/lib/core/card_models.dart',
    roots: ['services/card-issuing/src'],
    models: CARD_SOURCES,
  },
  {
    service: 'merchant',
    out: 'apps/mobile/lib/core/merchant_models.dart',
    roots: ['services/merchant/src'],
    models: MERCHANT_SOURCES,
  },
  {
    service: 'engagement',
    out: 'apps/mobile/lib/core/growth_models.dart',
    roots: ['services/engagement/src'],
    models: ENGAGEMENT_SOURCES,
  },
);

for (const bundle of BUNDLES) {
  CURRENT_ROOTS = bundle.roots;
  CURRENT_SERVICE = bundle.service;
  CURRENT_MODELS = bundle.models;
  seen = new Map();

  const out = header(bundle.service);
  emit(bundle, out);
  writeFileSync(`${ROOT}${bundle.out}`, `${out.join('\n')}\n`);

  console.log(`\nGenerated ${bundle.models.length} models → ${bundle.out}\n`);
  for (const [, tsName, dartName] of bundle.models) {
    console.log(`  ${tsName.padEnd(24)} → ${dartName}`);
  }
}
console.log('');

function emit(bundle, out) {
for (const [file, tsName, dartName] of bundle.models) {
  const source = readFileSync(`${ROOT}${file}`, 'utf8');

  const body = bodyOf(source, tsName);
  let fields = fieldsOf(body);

  /*
   * Inheritance is declared, never inferred — and an undeclared `extends` is a
   * hard error.
   *
   * `BillerView extends Biller` and the generator, having no entry for it,
   * emitted a `Biller` class containing one field: `triggers`. Every inherited
   * field — the name, the category, the reference length a screen validates
   * against — was silently dropped, and the class compiled perfectly. It was
   * caught by `verify_models.dart` failing to find `referenceLength`, which is
   * two gates deep for something the generator knew at the moment it read the
   * word `extends`.
   *
   * So: if an interface extends anything, `EXTENDS` must say where the parent
   * lives. Silence is refused rather than resolved by guessing.
   */
  const extendsName = extendsOf(source, tsName);
  if (extendsName) {
    const entry = EXTENDS[tsName];
    if (!entry) {
      throw new Error(
        `${tsName} extends ${extendsName} but has no EXTENDS entry — ` +
          'add one, or its parent\'s fields are dropped without a word',
      );
    }
    const [parentFile, parentName] = Array.isArray(entry) ? entry : [file, entry];
    const parentSource = parentFile === file ? source : readFileSync(`${ROOT}${parentFile}`, 'utf8');
    fields = [...fieldsOf(bodyOf(parentSource, parentName)), ...fields];
  }

  const inlineClasses = [];
  for (const f of fields) {
    f.mapped = mapType(f.type, f.name, source);
    if (!f.mapped.inline) continue;

    // `inlineName` for an array element, `dart` for a plain object field.
    const defaultName = f.mapped.inlineName ?? f.mapped.dart;
    const innerName = INLINE_NAMES[`${tsName}.${f.name}`] ?? defaultName;
    const shape = normalise(f.mapped.inline);

    const previous = seen.get(innerName);
    if (previous !== undefined) {
      if (previous !== shape) {
        throw new Error(
          `${tsName}.${f.name} wants to emit an inline class named ${innerName}, ` +
            'but that name is already taken by a different shape. Add an ' +
            `INLINE_NAMES entry for '${tsName}.${f.name}' — reusing it would ` +
            'silently drop the fields the two shapes do not share.',
        );
      }
      // Same name, same shape: one genuine type reached through two fields.
      f.mapped = { ...f.mapped, ...retarget(f.mapped, innerName) };
      continue;
    }

    seen.set(innerName, shape);
    const innerFields = fieldsOf(f.mapped.inline.replace(/^\{|\}$/g, ''));
    for (const i of innerFields) i.mapped = mapType(i.type, i.name, source);
    inlineClasses.push(renderClass(innerName, innerFields, []));
    f.mapped = { ...f.mapped, ...retarget(f.mapped, innerName) };
  }

  out.push(renderClass(dartName, fields, inlineClasses));
  out.push('');
}
}
