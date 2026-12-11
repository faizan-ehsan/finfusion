#!/usr/bin/env node
/**
 * Gives the seed user some M04 history, so the mobile fixtures are not empty.
 *
 *   node scripts/seed-m04.mjs
 *
 * ## Why this exists
 *
 * `capture-api-fixtures.mjs` freezes real responses so `tool/verify_models.dart`
 * can decode them through the generated Dart. Eight of the fourteen M04
 * endpoints came back with nothing on the first capture, because the seeded user
 * has never paid a bill, topped anything up, saved anything, or sent money
 * abroad. A fixture with an empty `data` array makes its check vacuous — it
 * passes by having nothing to look at, which is the failure mode the capture
 * script warns about in its own output.
 *
 * So this drives the real endpoints, through the gateway, exactly as a user
 * would. It is idempotent in the sense that mattering twice is harmless: a
 * second run adds a second bill and a second pocket, which is fine for fixtures.
 *
 * It creates nothing the app cannot create. Anything it cannot do through the
 * public API is left undone rather than reached around.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const EMAIL = process.env.SEED_EMAIL ?? 'ayesha@finfusion.local';
const FIXTURES = fileURLToPath(new URL('../apps/mobile/test/fixtures/', import.meta.url));

const idem = () => `seed-m04-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

let token = null;
const req = async (path, opts = {}) => {
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
};

const step = (label, ok, detail = '') =>
  console.log(`  ${ok ? 'ok  ' : 'skip'} ${label}${detail ? ` — ${detail}` : ''}`);

async function main() {
  console.log('\nSeeding M04 history for the mobile fixtures\n');

  const login = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!login.body?.accessToken) {
    console.error(`Cannot sign in as ${EMAIL} (${login.status}). Is the stack up and seeded?`);
    process.exit(1);
  }
  token = login.body.accessToken;

  /*
   * Step up once, up front.
   *
   * A first bill, a first auto-pay rule and a first transfer to a new recipient
   * are all gated on `step_up_required` — the same guard `/send` has. The
   * elevated token replaces the ordinary one rather than riding beside it.
   */
  const stepped = await req('/auth/step-up', {
    method: 'POST',
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (stepped.body?.accessToken) token = stepped.body.accessToken;
  step('stepped up', Boolean(stepped.body?.accessToken));

  /*
   * One small P2P payment, captured as a fixture.
   *
   * Written from here rather than from `capture-api-fixtures.mjs` because it is
   * the *create* response that carries `PaymentView`, and capturing is a
   * read-only job. `GET /payments/:id` is not a substitute: it answers a
   * hand-rolled projection of the raw row, in minor units, with no `recipient`
   * at all (see `docs/known-gaps.md`).
   *
   * The fixture matters because of what its absence hid. `PaymentView.recipient`
   * and `ScheduleView.recipient` are different shapes; the model generator named
   * both inline classes `Recipient`, kept the first, and pointed the second at
   * it. `Payment.recipient` was decoded by a `fromJson` beginning
   * `j['handle'] as String`, and a payment response has no `handle` — so every
   * P2P send on mobile threw on decode. Nothing had ever decoded a `Payment`.
   */
  const contacts = await req('/payments/favorites');
  const payee = (contacts.body?.data ?? []).find((c) => c.tag);
  if (payee) {
    const sent = await req('/payments/p2p', {
      method: 'POST',
      headers: { 'idempotency-key': idem() },
      body: JSON.stringify({ to: payee.tag, asset: 'USD', amount: '1.00', note: 'fixture' }),
    });
    step('sent 1.00 P2P', sent.status < 400, `${payee.tag} ${sent.status}`);
    if (sent.body?.id) {
      writeFileSync(FIXTURES + 'payment.json', `${JSON.stringify(sent.body, null, 2)}\n`);
      step('wrote payment.json', true, 'apps/mobile/test/fixtures/');
    }
  } else {
    step('sent 1.00 P2P', false, 'no favourite with a tag to pay');
  }

  // --- A paid bill, and a saved biller ---------------------------------------
  const billers = await req('/billers');
  const biller = billers.body?.data?.[0] ?? null;

  if (biller) {
    const reference = '0'.repeat(Math.max(0, biller.referenceLength - 4)) + '1234';
    const fetched = await req('/bills/fetch', {
      method: 'POST',
      body: JSON.stringify({ billerId: biller.id, reference }),
    });
    step('fetched a bill', fetched.status < 400, `${biller.name} ${fetched.status}`);

    if (fetched.body?.id) {
      const paid = await req(`/bills/${fetched.body.id}/pay`, {
        method: 'POST',
        headers: { 'idempotency-key': idem() },
        body: JSON.stringify({}),
      });
      step('paid it', paid.status < 400, `status ${paid.status}`);
    }

    const saved = await req('/bills/saved', {
      method: 'POST',
      body: JSON.stringify({ billerId: biller.id, reference, nickname: 'Home electricity' }),
    });
    step('saved the biller', saved.status < 400, `status ${saved.status}`);
  }

  // --- A top-up --------------------------------------------------------------
  const operators = await req('/topups/operators');
  const operator = operators.body?.data?.[0] ?? null;
  if (operator) {
    const msisdn = `0${operator.prefixes?.[0] ?? '300'}1234567`.slice(0, 11);
    const topup = await req('/topups', {
      method: 'POST',
      headers: { 'idempotency-key': idem() },
      body: JSON.stringify({ msisdn, asset: 'PKR', amount: '200.00', operatorId: operator.id }),
    });
    step('sent a top-up', topup.status < 400, `${operator.name} ${topup.status}`);

    const number = await req('/topups/numbers', {
      method: 'POST',
      body: JSON.stringify({ msisdn, label: 'Ammi' }),
    });
    step('saved the number', number.status < 400, `status ${number.status}`);
  }

  // --- A savings pocket, with something in it --------------------------------
  const pocket = await req('/savings/pockets', {
    method: 'POST',
    headers: { 'idempotency-key': idem() },
    body: JSON.stringify({
      name: 'Hajj fund',
      asset: 'PKR',
      goal: '250000.00',
      openingDeposit: '5000.00',
    }),
  });
  step('opened a goal pocket', pocket.status < 400, `status ${pocket.status}`);

  if (pocket.body?.id) {
    const dep = await req(`/savings/pockets/${pocket.body.id}/deposit`, {
      method: 'POST',
      headers: { 'idempotency-key': idem() },
      body: JSON.stringify({ amount: '1500.00' }),
    });
    step('added to it', dep.status < 400, `status ${dep.status}`);
  }

  /*
   * A term deposit as well, so `Pocket.term` is exercised. It is the one nested
   * object on that model, and a fixture where every pocket has `term: null`
   * would check the field exists and nothing about parsing it.
   */
  const term = await req('/savings/deposits', {
    method: 'POST',
    headers: { 'idempotency-key': idem() },
    body: JSON.stringify({
      name: '6-month deposit',
      asset: 'PKR',
      principal: '10000.00',
      termDays: 180,
    }),
  });
  step('opened a term deposit', term.status < 400, `status ${term.status}`);

  // --- A remittance ----------------------------------------------------------
  /*
   * Pick a corridor the user can actually fund.
   *
   * Corridors are keyed by `sendAsset`, and the first one is GBP — which this
   * user does not hold, so the transfer answered `insufficient_funds ... balance
   * 0, needs 15389`. A seeding script that takes `[0]` is a script that seeds
   * whatever happens to be first; matching against the funded wallets is one
   * extra request and the difference between a fixture and an error message.
   */
  const wallets = await req('/wallets');
  const funded = new Set(
    (wallets.body?.data ?? [])
      .filter((w) => Number(w.available ?? w.balance ?? 0) > 0)
      .map((w) => w.asset),
  );

  const corridors = await req('/remit/corridors');
  const all = corridors.body?.data ?? [];
  const corridor = all.find((c) => funded.has(c.sendAsset)) ?? null;
  if (!corridor) {
    step('picked a corridor', false, `funded: ${[...funded].join(', ') || 'none'}`);
  }
  if (corridor) {
    const quote = await req('/remit/quote', {
      method: 'POST',
      body: JSON.stringify({ corridorId: corridor.id, sendAmount: '150.00' }),
    });
    /*
     * Cash pickup, or a bank — not the wallet option.
     *
     * `wallet` delivery resolves `recipientDetail` as a **FinFusion handle**,
     * so an arbitrary phone number answers `404 No account matches that
     * handle`. That is the service being right and the first version of this
     * script being wrong: it took the first available option, which is the
     * wallet one, and read the 404 as a missing route.
     */
    const options = quote.body?.options ?? [];
    const option =
      options.find((o) => o.available && o.delivery === 'cash_pickup') ??
      options.find((o) => o.available && o.delivery === 'bank') ??
      null;
    step(
      'priced a corridor',
      Boolean(option),
      `${options.length} options, using ${option?.delivery ?? 'none'}`,
    );

    if (option) {
      const detail =
        option.delivery === 'bank' ? 'PK36SCBL0000001123456702' : '+923001234567';
      const sent = await req('/remit', {
        method: 'POST',
        headers: { 'idempotency-key': idem() },
        body: JSON.stringify({
          quoteId: option.quoteId,
          recipientName: 'Fatima Noor',
          recipientDetail: detail,
          saveAs: 'Fatima',
        }),
      });
      step('sent it', sent.status < 400, `status ${sent.status}`);
    }
  }

  // --- A budget --------------------------------------------------------------
  const categories = await req('/insights/categories');
  const spending = (categories.body?.data ?? []).find((c) => c.isSpending) ?? null;
  if (spending) {
    const budget = await req('/insights/budgets', {
      method: 'PUT',
      body: JSON.stringify({ category: spending.slug, asset: 'USD', amount: '400.00' }),
    });
    step('set a budget', budget.status < 400, `${spending.slug} ${budget.status}`);
  }

  console.log('\nNow re-capture:  node scripts/capture-api-fixtures.mjs\n');
}

main().catch((e) => {
  console.error('\nseed-m04 crashed:', e.message);
  process.exit(1);
});
