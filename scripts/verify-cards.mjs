#!/usr/bin/env node
/**
 * The P05 acceptance walk, driven against a running stack.
 *
 * > "Create a virtual card → purchase at a simulated merchant → 3DS challenge →
 * > capture → refund → chargeback, each visible in-app and in the ledger; a
 * > control blocks a channel; push fires on each event."
 *
 * ## It asserts amounts, not just status codes
 *
 * Every money assertion is to the minor unit, and the ledger invariant is
 * re-checked after every posting stage. M04 learned this twice: a 200 that
 * moved the wrong amount looks exactly like a 200 that moved the right one, and
 * `payout.item.completed` shipped minor units through a schema that accepted
 * them because "4250" and "42.50" are both decimal strings.
 *
 * ## Preconditions exit 2, failures exit 1
 *
 * A stack that is not running is not a test failure — it is a test that did not
 * run, and reporting it as a failure is how a red gate gets ignored.
 *
 * ## The clause that was missing, and why it mattered most
 *
 * The criterion ends *"and push fires on each event"*, and until P5.10 nothing
 * checked it. The omission was not theoretical: the relay published seven card
 * topics the notification service had no template for, so it rendered seven
 * kinds of **blank notification** — a title and body of empty string, stored and
 * pushed, with every service reporting success end to end. Six hundred lines of
 * card tests were green throughout.
 *
 * So the push section below asserts three things, in order of how badly each
 * failed before it existed:
 *
 * 1. the notification **exists** for the event — the blank-template failure;
 * 2. its title and body are **non-empty** — same failure, seen from the reader's
 *    side rather than the catalogue's;
 * 3. no `{{placeholder}}` survives rendering — the *second* form, where a
 *    template names a variable its event does not carry and the reader gets a
 *    plausible sentence with a hole in it.
 *
 * Notifications are matched on `data.cardId`, which every card payload carries,
 * so a shared sandbox inbox cannot lend this walk somebody else's evidence.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PASSWORD, freshUser, stepUp } from './lib/fresh-user.mjs';
import { gatewayApi, moneyApi } from './ports.mjs';

const GW = gatewayApi();
const MONEY = moneyApi();
const REPORT = fileURLToPath(new URL('../docs/demos/phase-5-acceptance.md', import.meta.url));
mkdirSync(fileURLToPath(new URL('../docs/demos/', import.meta.url)), { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];

/**
 * Everything printed is also kept, so the run can leave evidence behind.
 *
 * P04's Definition of Done says "Acceptance pass" and P05's says the same; the
 * Phase 4 walk answers it with `docs/demos/phase-4-acceptance.md`, a transcript
 * of the run that produced the claim. A tag whose only evidence is a sentence in
 * its own message is the thing that went wrong at `v0.4.0`.
 */
const lines = [];
const say = (s) => {
  console.log(s);
  lines.push(s);
};

function ok(what, detail = '') {
  passed++;
  say(`  ok   ${what}${detail ? ` — ${detail}` : ''}`);
}

function bad(what, detail = '') {
  failed++;
  failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
  say(`  FAIL ${what}${detail ? ` — ${detail}` : ''}`);
}

function check(condition, what, detail = '') {
  if (condition) ok(what, detail);
  else bad(what, detail);
  return condition;
}

function precondition(message) {
  console.error(`\nPRECONDITION NOT MET: ${message}\n`);
  console.error('Start and seed the stack first:');
  console.error('  pnpm build');
  console.error('  powershell -File scripts/restart-all.ps1');
  console.error('  node scripts/seed.js\n');
  process.exit(2);
}

// --- HTTP --------------------------------------------------------------------

let token = null;

async function api(method, path, body, extraHeaders = {}) {
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    /* some routes answer 204 */
  }
  return { status: res.status, body: payload };
}

/**
 * A card-network call, with the `Idempotency-Key` the server requires since
 * P5.10. Pass `key` to replay a specific attempt; omit it for a fresh one.
 */
function net(path, body, key = `vc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`) {
  return api('POST', path, body, { 'idempotency-key': key });
}

/** Minor units from a decimal string, so assertions are exact. */
function minor(decimal, scale = 2) {
  const [whole, frac = ''] = String(decimal).split('.');
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt((frac + '0'.repeat(scale)).slice(0, scale));
}

async function usdAvailable() {
  const { body } = await api('GET', '/wallets');
  const wallet = (body?.data ?? []).find((w) => w.asset === 'USD');
  return minor(wallet?.available ?? '0');
}

/**
 * The invariant, read from the shape the money service actually returns:
 * `{ invariant: { ok, drift: [] } }`. `drift` is an **array** of offending
 * assets, not a number — an empty one is the healthy case.
 *
 * Worth being exact about, because the first version of this read `body.ok` and
 * `body.drift`, got `undefined` for both, and reported a failure that said
 * `ok=undefined` — which is a gate reporting on its own misreading rather than
 * on the system. The same fault M04 hit when a walk blamed the product for a
 * URL missing its `/api/v1`.
 */
async function ledgerOk(stage) {
  const res = await fetch(`${MONEY}/health/ledger`);
  if (!res.ok) return bad(`ledger invariant after ${stage}`, `health returned ${res.status}`);
  const body = await res.json();
  const inv = body.invariant ?? {};
  const drift = Array.isArray(inv.drift) ? inv.drift : [inv.drift];
  const clean = inv.ok === true && drift.filter((d) => d !== undefined).length === 0;
  check(
    clean,
    `ledger invariant holds after ${stage}`,
    `ok=${inv.ok} drift=${JSON.stringify(inv.drift)}`,
  );
}

// --- The walk ----------------------------------------------------------------

async function main() {
  say('\nFinFusion — Phase 5 acceptance walk (P05 §Acceptance Criteria)\n');
  say(`Gateway ${GW}`);

  /*
   * An account this walk creates, rather than the richest of the seeded cast.
   *
   * The earlier version picked whichever of `sana/usman/bilal/ayesha` held the
   * most USD and stopped with a precondition below 200.00 — which is a gate
   * whose verdict depends on how much money the walks before it left behind.
   * The P5.10 battery is where that bill came due: the shared wallets reached
   * 6.14 USD and five walks failed at once, none of them saying "no money".
   *
   * `freshUser` signs up, clears KYC to tier 1, and waits for demo funding, so
   * this walk starts from a known 10,000.00 USD every time and cannot be made to
   * fail by the order the battery happens to run in. See `scripts/lib/fresh-user.mjs`.
   */
  say('\n  creating a funded cardholder…');
  const user = await freshUser({ prefix: 'cards-accept', minUsd: 200 });
  token = user.H.authorization.slice('Bearer '.length);
  const opening = await usdAvailable();
  say(`  signed in as ${user.email} — ${opening} USD minor\n`);

  // The ordinary token, kept so the wallet section can show that adding a card
  // to a phone is refused without a step-up.
  const plainToken = token;

  // Step-up, for the reveal and the PIN.
  const elevated = await stepUp(user);
  token = elevated.authorization.slice('Bearer '.length);

  // --- Create a virtual card ------------------------------------------------
  say('Issuing');
  const created = await api('POST', '/cards', {
    type: 'virtual',
    asset: 'USD',
    label: 'Acceptance',
  });
  if (!check(created.status === 201, 'a virtual card is issued', `status ${created.status}`)) {
    precondition(`card creation failed: ${JSON.stringify(created.body)}`);
  }
  const card = created.body;
  check(/^[0-9]{4}$/.test(card.last4), 'the card has a last4 for display', card.last4);
  check(
    typeof card.pan === 'string' && card.pan.length === 16,
    'the PAN is returned once, at creation',
    `${card.pan?.length} digits`,
  );
  check(luhn(card.pan), 'the PAN is Luhn-valid, as every validator will check');
  check(card.pan.endsWith(card.last4), 'last4 really is the last four of the PAN');

  // --- The vault holds ciphertext, not a card number ------------------------
  const listed = await api('GET', '/cards');
  const inList = (listed.body?.data ?? []).find((c) => c.id === card.id);
  check(Boolean(inList), 'the card appears in the list');
  check(
    inList && !('pan' in inList) && !('cvv' in inList),
    'listing cards never returns a PAN or CVV',
  );

  // --- Reveal is step-up gated ----------------------------------------------
  const revealed = await api('POST', `/cards/${card.id}/reveal`, {});
  check(
    revealed.status === 200,
    'reveal succeeds with a step-up token',
    `status ${revealed.status}`,
  );
  check(revealed.body?.pan === card.pan, 'reveal returns the same PAN the vault stored');

  // --- A control blocks a channel -------------------------------------------
  say('\nControls');
  await api('PUT', `/cards/${card.id}/controls`, { atm: false });
  const atmTry = await net('/card-network/authorize', {
    token: card.networkToken ?? (await networkToken(card.id)),
    merchantId: 'mrc-atm-central',
    amount: '20.00',
    asset: 'USD',
    channel: 'atm',
  });
  check(
    atmTry.status === 403,
    'a blocked channel is refused with 403, not 402',
    `status ${atmTry.status}`,
  );
  check(
    typeof atmTry.body?.error?.message === 'string' && /atm/i.test(atmTry.body.error.message),
    'and the reason names the channel the user turned off',
    atmTry.body?.error?.message,
  );

  await ledgerOk('a control-blocked attempt');

  const tok = await networkToken(card.id);

  // --- Purchase with a 3DS challenge ----------------------------------------
  say('\nPurchase → 3DS → capture');
  const before = await usdAvailable();

  const auth = await net('/card-network/authorize', {
    token: tok,
    merchantId: 'mrc-streamly',
    amount: '42.50',
    asset: 'USD',
    channel: 'online',
  });
  if (!check(auth.status === 200, 'an online purchase is authorized', `status ${auth.status}`)) {
    precondition(`authorize failed: ${JSON.stringify(auth.body)}`);
  }
  check(
    auth.body.status === 'pending_3ds',
    'a flagged merchant raises a 3DS challenge',
    auth.body.status,
  );

  const heldDuring3ds = await usdAvailable();
  check(
    heldDuring3ds === before,
    'no money is held while the challenge is outstanding',
    `${before} → ${heldDuring3ds}`,
  );

  const wrong = await api('POST', '/3ds/verify', {
    challengeId: auth.body.challengeId,
    code: '000000',
  });
  check(
    wrong.status === 400 || wrong.status === 403,
    'a wrong 3DS code is refused',
    `status ${wrong.status}`,
  );

  const verified = await api('POST', '/3ds/verify', {
    challengeId: auth.body.challengeId,
    code: auth.body.demoCode,
  });
  if (
    !check(
      verified.status === 200,
      'the right code approves the purchase',
      `status ${verified.status}`,
    )
  ) {
    precondition(`3ds verify failed: ${JSON.stringify(verified.body)}`);
  }
  check(verified.body.threeDs === true, 'and the approval records that 3DS was used');

  const afterAuth = await usdAvailable();
  check(
    before - afterAuth === minor('42.50'),
    'the hold moved exactly the authorized amount out of available',
    `expected -4250, moved ${before - afterAuth}`,
  );
  await ledgerOk('an authorization hold');

  // --- Partial capture, then the rest ---------------------------------------
  const partial = await net('/card-network/capture', {
    authorizationId: verified.body.authorizationId,
    amount: '30.00',
  });
  check(partial.status === 200, 'a partial capture succeeds', `status ${partial.status}`);
  check(
    partial.body?.remainingAuthorized === '12.50',
    'and the rest stays authorized, so a split shipment can capture again',
    partial.body?.remainingAuthorized,
  );

  const afterPartial = await usdAvailable();
  check(
    afterPartial === afterAuth,
    'a capture does not change available — it converts a hold',
    `${afterAuth} → ${afterPartial}`,
  );
  await ledgerOk('a partial capture');

  const rest = await net('/card-network/capture', {
    authorizationId: verified.body.authorizationId,
  });
  check(rest.status === 200, 'the remainder captures', `status ${rest.status}`);
  check(
    rest.body?.remainingAuthorized === '0.00',
    'leaving nothing authorized',
    rest.body?.remainingAuthorized,
  );
  await ledgerOk('the final capture');

  // --- Refund ---------------------------------------------------------------
  say('\nRefund and chargeback');
  const refund = await net('/card-network/refund', {
    captureId: partial.body.captureId,
    amount: '10.00',
    reason: 'Acceptance walk',
  });
  check(refund.status === 200, 'a partial refund succeeds', `status ${refund.status}`);

  const afterRefund = await usdAvailable();
  check(
    afterRefund - afterPartial === minor('10.00'),
    'the refund returns exactly its amount to available',
    `expected +1000, moved ${afterRefund - afterPartial}`,
  );
  await ledgerOk('a refund');

  const over = await net('/card-network/refund', {
    captureId: partial.body.captureId,
    amount: '999.00',
  });
  check(
    over.status === 400,
    'refunding more than was captured is refused',
    `status ${over.status}`,
  );

  // --- Chargeback -----------------------------------------------------------
  const cb = await net('/card-network/chargeback', {
    captureId: rest.body.captureId,
    reasonCode: '10.4',
    reason: 'Acceptance walk dispute',
  });
  check(cb.status === 200, 'a chargeback succeeds', `status ${cb.status}`);

  const afterCb = await usdAvailable();
  check(
    afterCb - afterRefund === minor('12.50'),
    'the disputed amount comes back to the cardholder',
    `expected +1250, moved ${afterCb - afterRefund}`,
  );
  await ledgerOk('a chargeback');

  // --- Visible in-app -------------------------------------------------------
  say('\nVisible in the app');
  const detail = await api('GET', `/cards/${card.id}`);
  check(detail.status === 200, 'the card detail loads');
  const txns = detail.body?.transactions ?? [];
  check(
    txns.length >= 2,
    'the purchase and the blocked attempt are both in the card history',
    `${txns.length} rows`,
  );
  check(
    txns.some((t) => t.status === 'captured' || t.status === 'partially_captured'),
    'the captured purchase is visible',
  );
  check(
    txns.some((t) => t.declineCode === 'channel_blocked'),
    'and so is the decline, with the reason the user can act on',
  );

  // --- Transaction detail (P5.11) --------------------------------------------
  //
  // "Each visible in-app" had a list row and nothing behind it until P5.11.
  const txd = await api('GET', `/cards/${card.id}/transactions/${verified.body.authorizationId}`);
  check(txd.status === 200, 'the purchase opens as a transaction', `status ${txd.status}`);
  const kinds = (txd.body?.timeline ?? []).map((e) => e.kind);
  for (const kind of ['card.3ds_issued', 'card.auth_approved', 'card.captured', 'card.refunded', 'card.charged_back']) {
    check(kinds.includes(kind), `its timeline shows ${kind}`, kinds.join(' → '));
  }
  check(
    txd.body?.transaction?.refunded === '10.00' && txd.body?.transaction?.disputed === '12.50',
    'and what came back, by refund and by dispute',
    `refunded ${txd.body?.transaction?.refunded}, disputed ${txd.body?.transaction?.disputed}`,
  );
  const listedRow = txns.find((t) => t.id === verified.body.authorizationId);
  check(
    listedRow?.refunded === '10.00',
    'the list row carries the refund too, so a refunded purchase reads as one',
    listedRow?.refunded,
  );

  // --- Freeze blocks ---------------------------------------------------------
  say('\nFreeze');
  const frozen = await api('POST', `/cards/${card.id}/freeze`);
  check(frozen.status === 200, 'the card freezes', `status ${frozen.status}`);
  const whileFrozen = await net('/card-network/authorize', {
    token: tok,
    merchantId: 'mrc-daily-grocer',
    amount: '5.00',
    asset: 'USD',
    channel: 'pos',
  });
  check(
    whileFrozen.status === 403,
    'a frozen card refuses a purchase',
    `status ${whileFrozen.status}`,
  );
  await api('POST', `/cards/${card.id}/unfreeze`);

  // --- A declined merchant ---------------------------------------------------
  const declined = await net('/card-network/authorize', {
    token: tok,
    merchantId: 'mrc-offline-outage',
    amount: '5.00',
    asset: 'USD',
    channel: 'pos',
  });
  check(
    declined.status === 402,
    'a merchant decline is a 402, not a 403',
    `status ${declined.status}`,
  );

  // --- 3-D Secure: a new code, and "that was not me" (P5.11) -----------------
  say('\n3-D Secure: reissue and deny');
  const beforeDeny = await usdAvailable();
  const pending = await net('/card-network/authorize', {
    token: tok,
    merchantId: 'mrc-streamly',
    amount: '19.00',
    asset: 'USD',
    channel: 'online',
  });
  check(pending.body?.status === 'pending_3ds', 'a second purchase is challenged', pending.body?.status);

  const reissued = await api('POST', '/3ds/challenge', { authorizationId: pending.body?.authorizationId });
  check(
    reissued.status === 200 &&
      reissued.body?.challengeId &&
      reissued.body.challengeId !== pending.body?.challengeId,
    'POST /3ds/challenge issues a new challenge',
    `status ${reissued.status}`,
  );
  const oldCode = await api('POST', '/3ds/verify', {
    challengeId: pending.body?.challengeId,
    code: pending.body?.demoCode,
  });
  check(
    oldCode.status === 409 &&
      (oldCode.body?.error?.details ?? []).some((d) => d.issue === 'three_ds_superseded'),
    'the old code stops working the moment the new one exists',
    `status ${oldCode.status}`,
  );

  const denied = await api('POST', '/3ds/verify', {
    challengeId: reissued.body?.challengeId,
    decision: 'deny',
  });
  check(
    denied.status === 200 && denied.body?.status === 'denied',
    'the cardholder can say "that was not me", with no code',
    `status ${denied.status}`,
  );
  const deniedTx = await api('GET', `/cards/${card.id}/transactions/${pending.body?.authorizationId}`);
  check(
    deniedTx.body?.transaction?.status === 'declined' &&
      deniedTx.body?.transaction?.declineCode === 'cardholder_declined',
    'and the purchase is declined as the cardholder’s decision',
    `${deniedTx.body?.transaction?.status} / ${deniedTx.body?.transaction?.declineCode}`,
  );
  check((await usdAvailable()) === beforeDeny, 'nothing was held for it at any point');
  const afterDeny = await api('POST', '/3ds/challenge', { authorizationId: pending.body?.authorizationId });
  check(afterDeny.status === 409, 'a declined purchase cannot be revived with a new code', `status ${afterDeny.status}`);
  await ledgerOk('a denied challenge');

  // --- Apple Pay / Google Pay (P5.11) -----------------------------------------
  say('\nWallets');
  token = plainToken;
  const noStepUp = await api('POST', `/cards/${card.id}/wallet-tokens`, {
    wallet: 'apple_pay',
    deviceName: 'Walk iPhone',
  });
  check(
    noStepUp.status === 403 && noStepUp.body?.error?.code === 'step_up_required',
    'adding a card to a phone needs a step-up, like revealing it',
    `status ${noStepUp.status} ${noStepUp.body?.error?.code ?? ''}`,
  );
  token = elevated.authorization.slice('Bearer '.length);

  const provisioned = await api('POST', `/cards/${card.id}/wallet-tokens`, {
    wallet: 'apple_pay',
    deviceName: 'Walk iPhone',
  });
  check(provisioned.status === 201, 'the card is added to Apple Pay', `status ${provisioned.status}`);
  check(
    /^\d{4}$/.test(provisioned.body?.dpanLast4 ?? '') && provisioned.body?.dpanLast4 !== card.last4,
    'the phone gets its own last four, not the card’s',
    `${provisioned.body?.dpanLast4} vs ${card.last4}`,
  );
  check(
    !JSON.stringify(provisioned.body ?? {}).includes('wtk_'),
    'and the token reference itself never leaves the server',
  );

  const tapKey = `vc-tap-${Date.now()}`;
  const tapped = await api(
    'POST',
    `/cards/${card.id}/wallet-tokens/${provisioned.body?.id}/tap`,
    { merchantId: 'mrc-daily-grocer', amount: '4.20' },
    { 'idempotency-key': tapKey },
  );
  check(
    tapped.status === 200 && tapped.body?.status === 'approved',
    'paying with the phone is authorized against the card',
    `status ${tapped.status}`,
  );
  const tappedRow = ((await api('GET', `/cards/${card.id}`)).body?.transactions ?? []).find(
    (t) => t.id === tapped.body?.authorizationId,
  );
  check(tappedRow?.wallet === 'apple_pay', 'and the purchase records that Apple Pay paid', tappedRow?.wallet);

  await api('POST', `/cards/${card.id}/freeze`);
  const tapFrozen = await api(
    'POST',
    `/cards/${card.id}/wallet-tokens/${provisioned.body?.id}/tap`,
    { merchantId: 'mrc-daily-grocer', amount: '1.00' },
    { 'idempotency-key': `${tapKey}-frozen` },
  );
  check(tapFrozen.status === 403, 'freezing the card stops the phone too', `status ${tapFrozen.status}`);
  await api('POST', `/cards/${card.id}/unfreeze`);

  const removed = await api('DELETE', `/cards/${card.id}/wallet-tokens/${provisioned.body?.id}`);
  check(removed.status === 200 && removed.body?.status === 'removed', 'the phone can be removed', `status ${removed.status}`);
  const tapRemoved = await api(
    'POST',
    `/cards/${card.id}/wallet-tokens/${provisioned.body?.id}/tap`,
    { merchantId: 'mrc-daily-grocer', amount: '1.00' },
    { 'idempotency-key': `${tapKey}-removed` },
  );
  check(tapRemoved.status === 404, 'a removed phone cannot pay', `status ${tapRemoved.status}`);
  await net('/card-network/void', { authorizationId: tapped.body?.authorizationId });
  await ledgerOk('wallet payments');

  // --- Retries and strangers --------------------------------------------------
  //
  // Two properties Shared Context line 9 and P05 §Security require and nothing
  // checked until P5.10: every money endpoint is idempotent, and nobody can act
  // on someone else's card. Both were missing from the network routes — a
  // retried authorization placed a second hold, and any signed-in user could
  // capture, refund or dispute any other user's transactions by id.
  say('\nRetries and strangers');

  const purchase = {
    token: tok,
    merchantId: 'mrc-daily-grocer',
    amount: '7.00',
    asset: 'USD',
    channel: 'pos',
  };

  const keyless = await api('POST', '/card-network/authorize', purchase);
  check(
    keyless.status === 400 &&
      (keyless.body?.error?.details ?? []).some((d) => d.issue === 'required'),
    'a network request with no Idempotency-Key is refused, not guessed at',
    `status ${keyless.status}`,
  );

  const beforeRetry = await usdAvailable();
  const k = `vc-retry-${Date.now()}`;
  const first = await net('/card-network/authorize', purchase, k);
  const retried = await net('/card-network/authorize', purchase, k);
  check(first.status === 200, 'the first attempt is authorized', `status ${first.status}`);
  check(
    retried.status === 200 && retried.body?.authorizationId === first.body?.authorizationId,
    'a retry with the same key returns the same authorization',
    `${first.body?.authorizationId} / ${retried.body?.authorizationId}`,
  );
  check(retried.body?.replayed === true, 'and says it is a replay');
  check(
    beforeRetry - (await usdAvailable()) === minor('7.00'),
    'the money is held once, not twice',
    `expected -700, moved ${beforeRetry - (await usdAvailable())}`,
  );

  const reused = await net('/card-network/authorize', { ...purchase, amount: '8.00' }, k);
  check(
    reused.status === 409 && reused.body?.error?.code === 'idempotency_conflict',
    'the same key with a different amount is refused',
    `status ${reused.status} ${reused.body?.error?.code ?? ''}`,
  );

  const ck = `vc-cap-${Date.now()}`;
  const cap1 = await net(
    '/card-network/capture',
    { authorizationId: first.body?.authorizationId, amount: '3.00' },
    ck,
  );
  const cap2 = await net(
    '/card-network/capture',
    { authorizationId: first.body?.authorizationId, amount: '3.00' },
    ck,
  );
  check(
    cap1.status === 200 && cap2.body?.captureId === cap1.body?.captureId,
    'a retried partial capture settles once',
    `${cap1.body?.captureId} / ${cap2.body?.captureId}`,
  );
  check(
    cap2.body?.remainingAuthorized === '4.00',
    'leaving 4.00 authorized, not 1.00',
    cap2.body?.remainingAuthorized,
  );

  // A stranger: signed in, but not the cardholder. Signup alone is enough —
  // the point is who they are, not what they own.
  const strangerEmail = `vc-stranger-${Date.now()}@finfusion.local`;
  const strangerSignup = await fetch(`${GW}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: strangerEmail, password: PASSWORD }),
  }).then((r) => r.json());
  const ownerToken = token;
  token = strangerSignup?.tokens?.accessToken;
  if (!token) precondition(`could not sign up a stranger: ${JSON.stringify(strangerSignup)}`);

  const sAuth = await net('/card-network/authorize', purchase);
  const sCap = await net('/card-network/capture', { authorizationId: first.body?.authorizationId });
  const sVoid = await net('/card-network/void', { authorizationId: first.body?.authorizationId });
  const sRefund = await net('/card-network/refund', {
    captureId: cap1.body?.captureId,
    amount: '1.00',
  });
  const sCb = await net('/card-network/chargeback', {
    captureId: cap1.body?.captureId,
    reasonCode: '10.4',
    reason: 'not mine',
  });
  token = ownerToken;

  const strangerStatuses = [sAuth, sCap, sVoid, sRefund, sCb].map((r) => r.status);
  check(
    strangerStatuses.every((s) => s === 404),
    'a stranger gets 404 on all five — the same answer as a missing id',
    strangerStatuses.join(' '),
  );
  const afterStranger = await usdAvailable();
  const ownerAuth = await api('GET', `/cards/${card.id}`);
  const stillHeld = (ownerAuth.body?.transactions ?? []).find(
    (t) =>
      t.id === first.body?.authorizationId || t.authorizationId === first.body?.authorizationId,
  );
  check(
    afterStranger === beforeRetry - minor('7.00'),
    'and nothing the stranger tried moved the cardholder’s money',
    `available ${afterStranger}`,
  );
  check(
    !stillHeld || ['partially_captured', 'approved'].includes(stillHeld.status),
    'the authorization is exactly where the cardholder left it',
    stillHeld?.status ?? 'not listed',
  );

  // Tidy: release the rest, so the whole-walk invariant sees a settled card.
  await net('/card-network/void', { authorizationId: first.body?.authorizationId });
  await ledgerOk('retries and strangers');

  await ledgerOk('the whole walk');

  // --- Push fires on each event ---------------------------------------------
  //
  // The last clause of the criterion, and the one that had nothing checking it.
  // Polled rather than read once: the path is card-issuing → outbox → relay →
  // notification service, and asserting immediately would test the relay's
  // scheduling rather than its correctness.
  say('\nPush');
  const inbox = await waitForCardNotifications(card.id, 10, 90_000);
  say(`  ${inbox.length} notification(s) for this card`);

  /*
   * Nothing arrived at all is its own finding, and it must not be reported as
   * seven small ones.
   *
   * It is also what stops the two rendering checks below from passing on an
   * empty list — "no notification is blank" is trivially true of no
   * notifications, and the first run of this section said exactly that while
   * every push in the walk was missing. A check that cannot fail when the
   * feature is entirely absent is not checking the feature.
   */
  check(
    inbox.length > 0,
    'the card produced notifications at all',
    inbox.length ? `${inbox.length} in the inbox` : 'none in 90s — is the outbox relay delivering?',
  );

  /**
   * What the walk did, and the text each event should have produced.
   *
   * Matched on a distinctive phrase from the EN template rather than the whole
   * string. Copy is allowed to be edited; a gate that fails on a comma teaches
   * people to edit the gate. What is *not* allowed is the notification being
   * absent, empty, or still holding a placeholder, and those are the three
   * assertions underneath.
   */
  const expected = [
    ['card.authorized', /approved on your card/i],
    ['card.declined', /card declined at/i],
    ['card.captured', /taken from your card/i],
    ['card.refunded', /refunded to your card/i],
    ['card.chargeback', /dispute opened for/i],
    ['card.frozen', /your card is frozen/i],
    ['card.unfrozen', /your card is active again/i],
    // P5.11
    ['card.3ds_challenge', /confirm .* at /i],
    ['card.wallet_added', /added to apple pay/i],
  ];

  for (const [topic, pattern] of expected) {
    const hit = inbox.find((n) => pattern.test(`${n.title ?? ''} ${n.body ?? ''}`));
    check(
      Boolean(hit),
      `push fired for ${topic}`,
      hit ? `"${hit.title}"` : 'nothing matched in 90s',
    );
  }

  /*
   * The approval names the merchant the purchase was actually made at.
   *
   * Its own check because "a notification arrived" and "the notification says
   * something true" are different claims, and the first one passed for a run
   * that read:
   *
   *     ok  push fired for card.authorized — "Merchant — 42.50 USD"
   *
   * The 3-D Secure path was handing `approve` an empty merchant id, so the
   * lookup fell back to the literal word "Merchant" on every challenged
   * purchase. Every variable rendered, nothing was blank, no placeholder
   * survived — and the one field the title exists for was a generic noun.
   *
   * Asserted against the name the merchant directory gives for the id this walk
   * bought from, rather than a hard-coded string, so it stays true if the demo
   * catalogue is re-seeded.
   */
  // The approval for *the 3-D Secure purchase*, found by its authorization id —
  // not "the first approval in the inbox". The inbox is newest-first, and once
  // the retries section added a second purchase, "first approval" silently
  // became that one: the check compared "Daily Grocer — 7.00 USD" against
  // Streamly and failed, about a notification that was perfectly correct. A check
  // that depends on how many other things the walk happened to do is measuring
  // the walk, not the product.
  const authorized = inbox.find(
    (n) =>
      n.data?.authorizationId === verified.body?.authorizationId &&
      /approved on your card/i.test(`${n.title ?? ''} ${n.body ?? ''}`),
  );
  const merchants = await api('GET', '/cards/merchants');
  const streamly = (merchants.body?.data ?? []).find((m) => m.id === 'mrc-streamly');
  if (authorized && streamly?.name) {
    check(
      String(authorized.title).includes(streamly.name),
      'the approval names the merchant, not a generic word',
      `"${authorized.title}" should name ${streamly.name}`,
    );
  } else {
    check(
      false,
      'the approval names the merchant, not a generic word',
      authorized ? 'mrc-streamly is not in the merchant directory' : 'no approval notification',
    );
  }

  // The blank-notification failure, seen from the reader's side. Every card
  // notification, not only the seven above — a card event that ships an empty
  // title is a defect whether or not this walk knows its name.
  const blank = inbox.filter((n) => !String(n.title ?? '').trim() || !String(n.body ?? '').trim());
  check(
    inbox.length > 0 && blank.length === 0,
    'no card notification is blank',
    blank.length ? `${blank.length} with an empty title or body` : `${inbox.length} rendered`,
  );

  // The second form: a template naming a variable its event does not carry.
  const holes = inbox.filter((n) => /\{\{|\}\}/.test(`${n.title ?? ''}${n.body ?? ''}`));
  check(
    inbox.length > 0 && holes.length === 0,
    'no notification leaks an unrendered placeholder',
    holes.length ? holes.map((n) => `"${n.title}"`).join(', ') : 'all substitutions resolved',
  );

  // --- Report ---------------------------------------------------------------
  say('');
  if (failed) {
    say(`FAIL — ${passed} passed, ${failed} failed\n`);
    for (const f of failures) say(`  · ${f}`);
    say('');
    writeReport('FAIL');
    process.exit(1);
  }
  say(`PASS — ${passed}/${passed} checks\n`);
  writeReport('PASS');
}

/**
 * This card's notifications, waited for rather than sampled.
 *
 * Filtered on `data.cardId`: the inbox belongs to an account this walk created,
 * so nothing else should be in it — but "should" is how a walk ends up passing
 * on another run's evidence, and every card payload carries the id anyway.
 *
 * Returns as soon as `want` have arrived, and returns what it has at the
 * deadline rather than throwing, so a missing *one* is reported as the one it
 * is instead of collapsing the whole section.
 *
 * ## Why the deadline is 90 seconds and not 10
 *
 * The relay ticks every 5 seconds, so a healthy steady state delivers well
 * inside ten. The deadline is not sized for the steady state; it is sized for
 * the queue.
 *
 * `drain()` takes the **oldest** fifty unpublished rows per tick. The first run
 * after the 404 was fixed had every card event ever emitted waiting in that
 * table, and this walk's own events were behind all of them — they arrived 33
 * seconds after they were written, and a 30-second deadline reported seven
 * missing pushes for a relay that was working correctly and catching up.
 *
 * A backlog is a real operating condition, not a test artefact, and a gate that
 * calls it a product failure is a gate that gets disbelieved.
 */
async function waitForCardNotifications(cardId, want, ms) {
  const deadline = Date.now() + ms;
  let seen = [];
  for (;;) {
    const { body } = await api('GET', '/notifications');
    seen = (body?.data ?? []).filter((n) => n?.data?.cardId === cardId);
    if (seen.length >= want || Date.now() >= deadline) return seen;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function writeReport(verdict) {
  writeFileSync(
    REPORT,
    `# Phase 5 — acceptance walk\n\n` +
      `Generated by \`scripts/verify-cards.mjs\` against a running stack.\n` +
      `This is the evidence for P05's Definition of Done line 1, *"Acceptance pass"*.\n\n` +
      `Criterion (P05 §Acceptance Criteria):\n\n` +
      `> Create a virtual card → purchase at a simulated merchant → 3DS challenge →\n` +
      `> capture → refund → chargeback, each visible in-app and in the ledger; a\n` +
      `> control blocks a channel; push fires on each event.\n\n` +
      `Run: \`node scripts/verify-cards.mjs\` (or \`pnpm verify:all\`)\n\n` +
      `**${verdict}** — ${passed} passed, ${failed} failed\n\n` +
      `\`\`\`\n${lines.join('\n')}\n\`\`\`\n`,
    'utf8',
  );
  console.log(`  → docs/demos/phase-5-acceptance.md\n`);
}

/** The network token is not on the card view; read it from the detail route. */
async function networkToken(cardId) {
  const { body } = await api('GET', `/cards/${cardId}`);
  return body?.card?.networkToken ?? body?.networkToken ?? null;
}

function luhn(pan) {
  if (!/^[0-9]+$/.test(pan ?? '')) return false;
  let sum = 0;
  let double = false;
  for (let i = pan.length - 1; i >= 0; i--) {
    let d = pan.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

main().catch((e) => {
  console.error(`\nverify-cards crashed: ${e.stack ?? e.message}\n`);
  process.exit(1);
});
