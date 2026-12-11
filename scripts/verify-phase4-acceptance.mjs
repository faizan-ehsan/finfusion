#!/usr/bin/env node
/**
 * Phase 4 acceptance walk — the first line of P04's Definition of Done.
 *
 *   node scripts/verify-phase4-acceptance.mjs
 *   pnpm verify:acceptance
 *
 * The stack must be up and seeded:
 *   pnpm build && powershell -File scripts/restart-all.ps1 && node scripts/seed.js
 *
 * ## Why this exists, written the day it was found missing
 *
 * P04 §Acceptance Criteria:
 *
 * > *"Every A.4 + remittance + mass-payout + savings + budgeting flow demoable
 * > end-to-end **with correct ledger postings and reconciliation**."*
 *
 * `v0.4.0` was tagged without it. Four of P4.12's five items were done — coverage
 * to 92.2%, both k6 scripts, the docs — and then the tag went on, with a message
 * claiming the Definition of Done had been "verified clause by clause". Its first
 * clause is *Acceptance pass*.
 *
 * The endpoint gates that stood in for it — `verify-web-screens.mjs` 44/44,
 * `verify-mobile-screens.mjs` 60/60 — check that endpoints answer. That is a
 * different claim. **An endpoint can answer 200 and post nothing to the ledger**,
 * and every screen in the app would still look right; the money simply would not
 * be there. Phases 1 and 2 each shipped an acceptance script for exactly this
 * reason. Phase 4 had none.
 *
 * ## What makes this an acceptance walk rather than a fifth endpoint gate
 *
 * Three things it does that the others do not:
 *
 *  - **It reads the wallet before and after each flow** and asserts the delta is
 *    the amount the API said it charged, to the minor unit. A response that
 *    reports `total: "1,240.00"` and moves nothing fails here and nowhere else.
 *  - **It checks the global ledger invariant** after every flow, not once at the
 *    end. Debits must equal credits per asset (`ok: true`, no drift). Checking
 *    only at the end tells you *something* broke; checking after each tells you
 *    which.
 *  - **It downloads the reconciliation report** and reconciles it against the
 *    batch's own counters — the criterion says "and reconciliation", and a
 *    report nobody has compared to anything is a file, not a reconciliation.
 *
 * Every flow moves real money in the sandbox. That is the point of an acceptance
 * walk and the reason it is a separate script from the gates that run constantly.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { gatewayApi, moneyApi } from './ports.mjs';

const GW = gatewayApi();
/**
 * The money service, including its `/api/v1` prefix.
 *
 * Omitting the prefix gave a clean 404 on every invariant check while every
 * money assertion around it passed — eight failures that looked like a broken
 * ledger and were a broken URL. `scripts/verify-phase2-final.js` has had the
 * right one since Phase 2; copying from the script that already works beats
 * deriving it from the controller decorator, which is what produced the 404.
 */
const MONEY = moneyApi();
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const REPORT = fileURLToPath(new URL('../docs/demos/phase-4-acceptance.md', import.meta.url));
mkdirSync(fileURLToPath(new URL('../docs/demos/', import.meta.url)), { recursive: true });

let pass = 0;
let fail = 0;
/**
 * Flows the criterion names that this run did not actually exercise.
 *
 * Counted separately and fatal to the verdict. The first working version of this
 * script skipped the bill payment for want of sandbox funds and printed
 * **PASS — 43/43** — a green acceptance walk with the headline A.4 flow not run.
 * A skipped acceptance criterion is not an acceptance pass, and a summary that
 * cannot tell those apart is the same fault as the k6 run that reported success
 * from 130,000 rate-limited requests.
 */
const skipped = [];
const lines = [];

const say = (s) => {
  console.log(s);
  lines.push(s);
};
const check = (label, ok, detail = '') => {
  if (ok) pass++;
  else fail++;
  say(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};
const heading = (s) => say(`\n${s}`);

let token = null;
async function api(path, init = {}) {
  const res = await fetch(`${GW}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

const idem = (tag) => `accept-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Minor units from a major-unit decimal string, exactly.
 *
 * String surgery, not `Number(x) * 100` — this script's whole job is asserting
 * that money is exact, and it would be absurd for the assertion itself to round
 * (ADR-006). Same reasoning as `apps/web/src/lib/minor.ts`.
 */
function toMinor(major, scale = 2) {
  const s = String(major).trim();
  const negative = s.startsWith('-');
  const raw = negative ? s.slice(1) : s;
  const [whole, frac = ''] = raw.split('.');
  const padded = (frac + '0'.repeat(scale)).slice(0, scale);
  const value = BigInt(`${whole}${padded}`);
  return negative ? -value : value;
}

/** The user's spendable balance in one asset, as a BigInt of minor units. */
async function available(asset) {
  const { body } = await api('/wallets');
  const rows = body?.data ?? body?.wallets ?? [];
  const w = rows.find((r) => r.asset === asset);
  if (!w) return null;
  return toMinor(w.available, w.scale ?? 2);
}

/**
 * The global ledger invariant: debits equal credits, per asset.
 *
 * Read straight from the money service rather than through the gateway — this
 * is an operator check, not a user one, and routing it through the user-facing
 * API would only add a way for it to be wrong.
 */
async function invariantOk() {
  const res = await fetch(`${MONEY}/health/ledger`);
  if (!res.ok) return { ok: false, why: `health/ledger ${res.status}` };
  const body = await res.json();
  const inv = body?.invariant;
  if (!inv) return { ok: false, why: 'no invariant in the health snapshot' };
  return {
    ok: inv.ok === true && (inv.drift?.length ?? 0) === 0,
    why: `ok=${inv.ok} drift=${inv.drift?.length ?? '?'} entries=${body.counts?.entries}`,
  };
}

/** Asserts the wallet moved by exactly `expectedMinor` (negative = money left). */
async function assertMoved(label, asset, before, expectedMinor) {
  const after = await available(asset);
  if (before === null || after === null) {
    check(label, false, 'no wallet to measure');
    return;
  }
  const moved = after - before;
  check(
    label,
    moved === expectedMinor,
    `expected ${expectedMinor}, wallet moved ${moved} (${before} → ${after})`,
  );
}

async function assertInvariant(after) {
  const inv = await invariantOk();
  check(`ledger invariant holds after ${after}`, inv.ok, inv.why);
}

// --- Sign in, and step up once -----------------------------------------------

say('\nFinFusion — Phase 4 acceptance walk (P04 §Acceptance Criteria)');
say(`\nGateway ${GW}`);

/**
 * Signs in as whichever seeded account can actually fund the walk.
 *
 * Not a convenience. The walk spends sandbox money, and after a few runs the
 * default account (`ayesha`) was down to **USD 125.32** while `sana` still held
 * 10,155.25 — so the walk reported "no affordable bill in 12 tries" and failed
 * a criterion the product satisfies perfectly well. Demo funding is one grant
 * per user and cannot top anyone back up.
 *
 * Any seeded user is an equally valid subject for an acceptance walk, so it
 * picks the richest rather than insisting on one that happens to be spent.
 * `SEED_EMAIL` still pins a specific account when that is what you want.
 */
{
  const candidates = process.env.SEED_EMAIL
    ? [process.env.SEED_EMAIL]
    : ['sana', 'usman', 'bilal', 'ayesha'].map((t) => `${t}@finfusion.local`);

  let best = null;
  for (const email of candidates) {
    const login = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    if (!login.body?.accessToken) continue;
    token = login.body.accessToken;
    const usd = await available('USD');
    if (best === null || (usd ?? 0n) > best.usd) best = { email, token, usd: usd ?? 0n };
  }

  if (!best) {
    console.error(`\n  Cannot sign in as any seeded account. Is the stack up and seeded?\n`);
    process.exit(1);
  }
  token = best.token;
  say(`  signed in as ${best.email} — the seeded account with the most USD (${best.usd} minor)`);

  // A first bill, a first transfer to a new recipient and a payout are all
  // step-up gated. The elevated token replaces the ordinary one.
  const stepped = await api('/auth/step-up', {
    method: 'POST',
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (stepped.body?.accessToken) token = stepped.body.accessToken;

  const inv = await invariantOk();
  check('the ledger is balanced before we start', inv.ok, inv.why);
}

/*
 * ## Funds are a precondition, not a result
 *
 * Every flow below moves real sandbox money, so the walk drains the seeded
 * wallet a little each run. On the third run the bill payment came back
 * `422 insufficient_funds` and the script reported three product FAILures for
 * what was the service refusing an overdraft — correctly, which is the whole
 * point of that check existing.
 *
 * Demo funding is idempotent per user (`POST /internal/funding/demo` grants
 * once), so it cannot top the wallet back up. The honest move is therefore to
 * **check first and stop**, naming the shortfall and how to clear it, rather
 * than running on and blaming the product for a shortage of test money.
 *
 * A precondition that fails is not a failed acceptance. It is a walk that was
 * never in a position to judge.
 */
{
  heading('Preconditions');
  const need = { PKR: toMinor('6000.00'), USD: toMinor('60.00') };
  const short = [];
  for (const [asset, minimum] of Object.entries(need)) {
    const have = await available(asset);
    const ok = have !== null && have >= minimum;
    check(
      `the ${asset} wallet can fund this walk`,
      ok,
      have === null ? 'no wallet' : `has ${have}, needs ${minimum}`,
    );
    if (!ok) short.push(asset);
  }

  if (short.length) {
    say(
      `\n  PRECONDITION NOT MET — ${short.join(' and ')} short.\n` +
        '  This walk spends sandbox money, and demo funding is one-per-user.\n' +
        '  Restore it:  node scripts/seed.js   (then re-run)\n',
    );
    process.exit(2);
  }
}

// --- A.4 — bill fetch → pay → receipt ----------------------------------------

heading('A.4  Bill: fetch → pay → ledger');
{
  const { body: billers } = await api('/billers');
  const biller = billers?.data?.[0];
  check('the biller directory is seeded', Boolean(biller), biller?.name);

  if (biller) {
    /*
     * Look for a bill the wallet can actually pay.
     *
     * The simulator derives the amount from `sha256(biller:reference:period)`,
     * so different references give different — and stable — amounts. Any
     * reference is a valid consumer number, so trying a few until one is
     * affordable is honest rather than a workaround: it is what a person with a
     * modest balance does anyway.
     *
     * Without this the walk was at the mercy of whichever amount the first
     * reference happened to hash to. It drew a $3,326 bill against a drained
     * sandbox wallet, skipped the payment, and still printed PASS.
     */
    let bill = null;
    let dear = null; // an expensive one, kept for the limit check below
    let tried = 0;
    /*
     * A ceiling as well as a floor.
     *
     * Affordability is not the only constraint: tier limits are server-enforced,
     * and a $3,925 bill came back `422 limit_exceeded` against a wallet holding
     * $10,155. Correct behaviour, and the walk reported it as three product
     * failures — the same mistake as blaming the product for a drained wallet,
     * one layer up.
     *
     * So the walk picks a bill comfortably inside the tier's daily cap, and the
     * expensive one it passed over is not wasted: it becomes the check that the
     * cap is actually enforced, which P04 §Security requires anyway.
     */
    /*
     * Sample a spread of references and take the **cheapest** payable one.
     *
     * Two reasons, both learned by running this repeatedly.
     *
     * *Reliability.* Taking the first candidate under the ceiling failed with
     * "none in 12 tries" whenever twelve consecutive hashes happened to land
     * high. An acceptance walk that passes or fails on a hash is a flake.
     *
     * *Sustainability.* The walk spends real sandbox money every run, and demo
     * funding is a single grant per user. Paying the cheapest bill instead of
     * the first acceptable one is the difference between a walk that can be run
     * all afternoon and one that drains the account it needs.
     */
    const CEILING = toMinor('1000.00');
    const funds = await available('USD');
    let throttled = false;

    /*
     * Six fetches, not twenty — and the reason is the same one k6 found.
     *
     * `POST /bills/fetch` is throttled to **20 per minute per user**: an
     * enumeration control, because it turns an arbitrary consumer number into an
     * account holder's name. A version of this loop that tried twenty references
     * spent the entire allowance and then read every 429 as "not a candidate",
     * so the walk reported **"no payable bill in 20 tries"** — and did so on two
     * runs out of three, passing on the third when the bucket had refilled. An
     * acceptance walk that flakes on a rate limiter teaches whoever sees it red
     * to re-run until it is green, which is the worst habit a gate can instil.
     *
     * So: few tries, small billers first, and a 429 is reported as a
     * precondition rather than silently counted as a miss.
     */
    const cheapFirst = [...(billers?.data ?? [])].sort((a, b) => {
      const rank = (c) => ['water', 'gas', 'tv', 'internet'].indexOf(c.category);
      return (rank(b) === -1 ? -1 : rank(b)) - (rank(a) === -1 ? -1 : rank(a));
    });

    for (const b of cheapFirst.slice(0, 6)) {
      if (bill || throttled) break;
      tried++;
      const reference =
        '0'.repeat(Math.max(0, b.referenceLength - 4)) + String(Date.now() % 10000).padStart(4, '0');
      const fetched = await api('/bills/fetch', {
        method: 'POST',
        body: JSON.stringify({ billerId: b.id, reference }),
      });
      if (fetched.status === 429) {
        throttled = true;
        break;
      }
      if (fetched.status !== 200 || !fetched.body?.id) continue;
      const candidate = fetched.body;
      if (candidate.alreadyPaid) continue;
      const total = toMinor(candidate.total);
      if (funds === null || funds < total) continue;
      if (total > CEILING) {
        dear ??= candidate;
        continue;
      }
      bill = candidate;
    }

    if (throttled) {
      say(
        '\n  PRECONDITION NOT MET — /bills/fetch is rate-limited (20/min per user).\n' +
          '  Something else has been fetching bills as this account. Wait a minute and re-run.\n',
      );
      process.exit(2);
    }

    check(
      'a payable bill is found',
      Boolean(bill),
      bill ? `${bill.total} ${bill.asset} after ${tried} reference(s)` : `none in ${tried} tries`,
    );
    if (!bill) skipped.push('A.4 bill payment — no affordable bill; re-seed the sandbox');

    if (bill) {
      const before = await available(bill.asset);
      const paid = await api(`/bills/${bill.id}/pay`, {
        method: 'POST',
        headers: { 'idempotency-key': idem('bill') },
        body: JSON.stringify({}),
      });
      check(
        'it pays',
        paid.status === 200,
        `status ${paid.status} · ${paid.body?.status ?? paid.body?.error?.code ?? ''} ${
          paid.body?.error?.message ?? ''
        }`.trim(),
      );
      check('and returns a ledger entry id', Boolean(paid.body?.entryId), paid.body?.entryId);

      // The criterion is "correct ledger postings" — so the wallet must fall by
      // exactly `total`, which is amount + surcharge + fee.
      await assertMoved(
        'the wallet fell by exactly the total charged',
        bill.asset,
        before,
        -toMinor(paid.body?.total ?? bill.total),
      );
      await assertInvariant('a bill payment');

      // Replay: the same idempotency key must not move money twice.
      const key = idem('bill-replay');
      const first = await api(`/bills/${bill.id}/pay`, {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify({}),
      });
      const beforeReplay = await available(bill.asset);
      const second = await api(`/bills/${bill.id}/pay`, {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify({}),
      });
      check(
        'paying an already-paid bill is refused or replayed, never charged twice',
        first.status !== 200 || second.body?.entryId === first.body?.entryId,
        `${first.status}/${second.status}`,
      );
      await assertMoved('and the wallet did not move again', bill.asset, beforeReplay, 0n);
    }

    /*
     * ## Why there is no "an over-limit bill is refused" check here
     *
     * There was one, briefly, and it was wrong — not in its implementation but
     * in its premise. It paid an expensive bill expecting a 422 and got a 200.
     *
     * The tier limit is a **rolling window**, not a per-payment ceiling. Whether
     * any given amount is refused depends on what the account has already spent
     * that day and month, so the same $2,125 bill is refused or accepted
     * depending on when the walk runs. An assertion whose truth depends on the
     * order of previous runs is a flake, and a flake in an acceptance walk is
     * worse than a missing check: it teaches whoever sees it red to re-run until
     * it is green.
     *
     * Cap enforcement is asserted where it can be controlled — the integration
     * suite sets the window deliberately (P04 §Testing, "auto-pay cap
     * enforcement"). The ceiling above survives for a different and honest
     * reason: it keeps this walk comfortably inside the window so that *it* is
     * repeatable.
     */
    if (dear) {
      say(
        `  note  passed over a ${dear.total} ${dear.asset} bill to stay inside the ` +
          'rolling tier window; cap enforcement is asserted in the integration suite',
      );
    }
  }
}

// --- A.4 — top-up -------------------------------------------------------------

heading('A.4  Top-up: detect → send → ledger');
{
  const { body: operators } = await api('/topups/operators');
  const op = operators?.data?.[0];
  const prefix = op?.prefixes?.[0];
  check('the operator catalogue is seeded', Boolean(prefix), op?.name);

  if (prefix) {
    const msisdn = `0${prefix}${'1'.repeat(Math.max(0, 10 - prefix.length))}`;
    const detect = await api(`/topups/detect?msisdn=${encodeURIComponent(msisdn)}`);
    check('detection resolves a national number', detect.body?.confident === true, msisdn);

    const before = await available('PKR');
    const sent = await api('/topups', {
      method: 'POST',
      headers: { 'idempotency-key': idem('topup') },
      body: JSON.stringify({ msisdn, asset: 'PKR', amount: '50.00', operatorId: op.id }),
    });
    check('a top-up sends', sent.status === 201, `${sent.status} · ${sent.body?.status}`);
    if (sent.status === 201) {
      await assertMoved(
        'the wallet fell by amount + fee',
        'PKR',
        before,
        -toMinor(sent.body.total),
      );
      await assertInvariant('a top-up');
    }
  }
}

// --- Remittance ---------------------------------------------------------------

heading('Remittance: quote → send → hold → track');
{
  const { body: corridors } = await api('/remit/corridors');
  // A corridor the seeded wallet can actually fund. Picking one the user has no
  // balance in produces a 422 that reads like a bug and is not — a mistake this
  // walk's predecessor made twice.
  const balances = {};
  for (const c of corridors?.data ?? []) {
    if (!(c.sendAsset in balances)) balances[c.sendAsset] = await available(c.sendAsset);
  }
  const corridor = (corridors?.data ?? []).find(
    (c) => (balances[c.sendAsset] ?? 0n) > toMinor('50.00'),
  );
  check('a corridor exists the wallet can fund', Boolean(corridor), corridor?.id);

  if (corridor) {
    const quoted = await api('/remit/quote', {
      method: 'POST',
      body: JSON.stringify({ corridorId: corridor.id, sendAmount: '25.00' }),
    });
    const options = quoted.body?.options ?? [];
    check('the quote prices every delivery method', options.length > 0, `${options.length} options`);
    check(
      'and each option shows the mid-market rate beside its own',
      options.every((o) => o.midRate && o.rate && typeof o.spreadBps === 'number'),
      'fee + rate + midRate + spreadBps',
    );

    // Bank delivery: a wallet delivery resolves the detail as a FinFusion handle
    // and 404s on a made-up one, which is the seeding mistake, not the app's.
    const option = options.find((o) => o.available && o.delivery === 'bank') ?? options.find((o) => o.available);
    if (option) {
      const before = await available(corridor.sendAsset);
      const sent = await api('/remit', {
        method: 'POST',
        headers: { 'idempotency-key': idem('remit') },
        body: JSON.stringify({
          quoteId: option.quoteId,
          recipientName: 'Acceptance Walk',
          recipientDetail: '01234567890123',
        }),
      });
      check('the transfer is funded', sent.status === 201, `${sent.status} · ${sent.body?.status}`);

      if (sent.status === 201) {
        // Held, not settled — the sender's money leaves now and the recipient's
        // arrives later. The wallet must fall by send + fee immediately.
        await assertMoved(
          'the wallet fell by send + fee at funding, not at delivery',
          corridor.sendAsset,
          before,
          -(toMinor(option.sendAmount) + toMinor(option.fee)),
        );
        await assertInvariant('a remittance is funded');

        check(
          'it declares the corridor stages the tracker draws',
          (sent.body?.stages?.length ?? 0) > 0,
          (sent.body?.stages ?? []).join(' → '),
        );
        const tracked = await api(`/remit/${sent.body.id}`);
        const timeline = tracked.body?.timeline ?? [];
        check(
          'and every timeline row names one of those stages',
          timeline.length > 0 && timeline.every((e) => !e.stage || tracked.body.stages.includes(e.stage)),
          `${timeline.length} step(s)`,
        );

        // One quote, one transfer — enforced by `remittances_quote_uq`.
        const reuse = await api('/remit', {
          method: 'POST',
          headers: { 'idempotency-key': idem('remit-reuse') },
          body: JSON.stringify({
            quoteId: option.quoteId,
            recipientName: 'Acceptance Walk',
            recipientDetail: '01234567890123',
          }),
        });
        check('a spent quote cannot fund a second transfer', reuse.status === 409, `${reuse.status}`);
      }
    }
  }
}

// --- Mass payout, and the reconciliation the criterion names ------------------

heading('Mass payout: intake → approval → execution → reconciliation');
{
  const iban = (account) => {
    const bban = `SCBL${String(account).padStart(16, '0')}`;
    const digits = `${bban}PK00`
      .split('')
      .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
      .join('');
    let rem = 0;
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
    return `PK${String(98 - rem).padStart(2, '0')}${bban}`;
  };

  const stamp = Date.now();
  const rows = ['recipient,amount,reference'];
  for (let i = 1; i <= 5; i++) {
    rows.push(`${iban(600000000000 + (stamp % 100000) * 100 + i)},1.00,accept-${stamp}-${i}`);
  }

  const created = await api('/payouts/batches/csv', {
    method: 'POST',
    headers: { 'idempotency-key': idem('payout') },
    body: JSON.stringify({
      asset: 'USD',
      csv: rows.join('\n'),
      mapping: { recipient: 'recipient', amount: 'amount', reference: 'reference' },
    }),
  });
  check('a batch is accepted', created.status === 201, `${created.status} · ${created.body?.status}`);
  check(
    'and it took every row rather than silently dropping any',
    created.body?.itemCount === 5 && (created.body?.rejected ?? []).length === 0,
    `itemCount ${created.body?.itemCount}, rejected ${(created.body?.rejected ?? []).length}`,
  );

  const batchId = created.body?.id;
  if (batchId) {
    /*
     * Wait for the queued chunks. Bounded, and it reports the state it gave up
     * in rather than asserting silently — "a live walk that waits on a worker is
     * a flaky walk" is a lesson already in `known-gaps.md`.
     */
    let batch = created.body;
    const terminal = ['completed', 'completed_with_errors', 'cancelled'];
    for (let i = 0; i < 60 && !terminal.includes(batch?.status); i++) {
      await new Promise((r) => setTimeout(r, 2000));
      batch = (await api(`/payouts/batches/${batchId}`)).body;
    }

    /*
     * Still running is not the same as wrong.
     *
     * The worker ticks every two seconds and takes a leadership lock, so a batch
     * can still be `processing` when the wait ends — most likely straight after
     * a restart, which is exactly when this walk tends to be run. Scoring that
     * as a product failure is the mistake `known-gaps.md` already records once:
     * *"a live walk that waits on a worker is a flaky walk"*.
     *
     * So a non-terminal batch is INCONCLUSIVE and says what it saw. A batch that
     * reached a terminal state and got the wrong answer is still a failure.
     */
    if (!terminal.includes(batch?.status)) {
      skipped.push(
        `payout execution — the batch was still ${batch?.status} after 2 minutes ` +
          `(paid ${batch?.paidCount}, failed ${batch?.failedCount}); the worker may have ` +
          'just restarted. Re-run.',
      );
      say(`  note  batch still ${batch?.status} after 2 minutes — not judged`);
    } else {
      check(
        'the batch runs to a terminal state',
        ['completed', 'completed_with_errors'].includes(batch?.status),
        `${batch?.status} · paid ${batch?.paidCount} failed ${batch?.failedCount}`,
      );
    }

    // The criterion says "and reconciliation". Downloading it is not enough;
    // it has to agree with the batch it reconciles.
    const recon = await api(`/payouts/batches/${batchId}/reconciliation`);
    const csv = typeof recon.body === 'string' ? recon.body : '';
    check('the reconciliation report downloads', recon.status === 200 && csv.length > 0, `${csv.length} bytes`);

    const headerPaid = recon.headers.get('x-payout-paid');
    const headerFailed = recon.headers.get('x-payout-failed');
    check(
      'its header totals match the batch counters',
      Number(headerPaid) === batch?.paidCount && Number(headerFailed) === batch?.failedCount,
      `report ${headerPaid}/${headerFailed} vs batch ${batch?.paidCount}/${batch?.failedCount}`,
    );

    const dataRows = csv.trim().split('\n').slice(1).filter(Boolean);
    check(
      'and it has one row per item, so nothing is unaccounted for',
      dataRows.length === batch?.itemCount,
      `${dataRows.length} rows vs ${batch?.itemCount} items`,
    );

    await assertInvariant('a payout batch');
  }
}

// --- Savings ------------------------------------------------------------------

heading('Savings: pocket → deposit → withdraw → ledger');
{
  const created = await api('/savings/pockets', {
    method: 'POST',
    headers: { 'idempotency-key': idem('pocket') },
    body: JSON.stringify({ name: `Acceptance ${Date.now()}`, asset: 'PKR', goal: '10000.00' }),
  });
  check('a goal pocket is created', created.status === 201, `${created.status}`);

  const pocketId = created.body?.id;
  if (pocketId) {
    const before = await available('PKR');
    const deposited = await api(`/savings/pockets/${pocketId}/deposit`, {
      method: 'POST',
      headers: { 'idempotency-key': idem('deposit') },
      body: JSON.stringify({ amount: '100.00' }),
    });
    check('money moves into it', deposited.status === 200 || deposited.status === 201, `${deposited.status}`);
    await assertMoved(
      'the spending wallet fell by the deposit',
      'PKR',
      before,
      -toMinor('100.00'),
    );
    check(
      'and the pocket balance rose by the same',
      toMinor(deposited.body?.balance ?? '0') >= toMinor('100.00'),
      `pocket ${deposited.body?.balance}`,
    );
    await assertInvariant('a savings deposit');

    const beforeWithdraw = await available('PKR');
    const withdrawn = await api(`/savings/pockets/${pocketId}/withdraw`, {
      method: 'POST',
      headers: { 'idempotency-key': idem('withdraw') },
      body: JSON.stringify({ amount: '40.00' }),
    });
    check('and back out again', withdrawn.status === 200 || withdrawn.status === 201, `${withdrawn.status}`);
    await assertMoved('the spending wallet rose by the withdrawal', 'PKR', beforeWithdraw, toMinor('40.00'));
    await assertInvariant('a savings withdrawal');

    const movements = await api(`/savings/pockets/${pocketId}/movements?limit=10`);
    const signed = movements.body?.data ?? [];
    check(
      'the movement history is signed, so a withdrawal is not a deposit',
      signed.some((m) => String(m.amount).startsWith('-')),
      signed.map((m) => `${m.source} ${m.amount}`).join(', '),
    );

    // A term deposit and its projection — the criterion names savings as a flow,
    // and the locked half is the part with money at stake.
    const projection = await api('/savings/projection', {
      method: 'POST',
      body: JSON.stringify({ principal: '5000.00', termDays: 90, asset: 'PKR' }),
    });
    check(
      'a term deposit is priced before it is opened',
      projection.status < 400 && String(projection.body?.projectedProfit).includes('.'),
      `${projection.body?.projectedProfit} @ ${projection.body?.rateBps} bps`,
    );
  }
}

// --- Budgeting ----------------------------------------------------------------

heading('Budgeting: categorised movements → insights → budgets');
{
  const spend = await api('/insights/spend');
  check('spend analysis answers', spend.status === 200, `${spend.body?.total} ${spend.body?.currency}`);
  check(
    'and separates what is not spending from what is',
    Array.isArray(spend.body?.categories) && Array.isArray(spend.body?.excluded),
    `${spend.body?.categories?.length} categories, ${spend.body?.excluded?.length} excluded`,
  );

  const cashflow = await api('/insights/cashflow?months=6');
  check(
    'cashflow returns months, not a list envelope',
    Array.isArray(cashflow.body?.months) && cashflow.body.months.length > 0,
    `${cashflow.body?.months?.length} months`,
  );

  const setBudget = await api('/insights/budgets', {
    method: 'PUT',
    body: JSON.stringify({ category: 'bills', asset: 'USD', amount: '400.00' }),
  });
  check('a budget can be set', setBudget.status === 200 || setBudget.status === 201, `${setBudget.status}`);

  const budgets = await api('/insights/budgets');
  const bills = (budgets.body?.data ?? []).find((b) => b.category === 'bills');
  check(
    'and it reports spend against the cap',
    Boolean(bills) && typeof bills.usedPercent === 'number',
    bills ? `${bills.spent} of ${bills.amount} (${bills.usedPercent}%)` : 'not found',
  );

  // The categoriser fed by every flow above — if bills, top-ups and remittances
  // did not reach it, this is empty and the analytics half is decorative.
  const txs = await api('/insights/transactions?limit=25');
  const kinds = new Set((txs.body?.data ?? []).map((t) => t.kind));
  check(
    'the categoriser saw this phase’s flows',
    kinds.size > 1,
    [...kinds].join(', ') || 'nothing categorised',
  );
}

// --- The invariant, one last time --------------------------------------------

heading('Ledger');
await assertInvariant('the whole walk');

// --- Report -------------------------------------------------------------------

const verdict =
  fail > 0
    ? 'FAIL'
    : skipped.length
      ? 'INCONCLUSIVE'
      : 'PASS';
say(`\n${verdict} — ${pass}/${pass + fail} checks`);
if (skipped.length) {
  say('\n  Flows the criterion names that this run did not exercise:');
  for (const s of skipped) say(`    · ${s}`);
  say('\n  An acceptance walk that skipped a criterion has not passed it.');
}
say('');

writeFileSync(
  REPORT,
  `# Phase 4 — acceptance walk\n\n` +
    `Generated by \`scripts/verify-phase4-acceptance.mjs\` against a running stack.\n` +
    `This is the evidence for P04's Definition of Done line 1, *"Acceptance pass"*.\n\n` +
    `Run: \`pnpm verify:acceptance\`\n\n` +
    `\`\`\`\n${lines.join('\n')}\n\`\`\`\n`,
  'utf8',
);
console.log(`  → docs/demos/phase-4-acceptance.md\n`);

process.exit(fail === 0 && skipped.length === 0 ? 0 : 1);
