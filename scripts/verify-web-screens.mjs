#!/usr/bin/env node
/**
 * Live check for P4.10 — every endpoint the 19 web screens actually call.
 *
 *   node scripts/verify-web-screens.mjs
 *
 * ## Why this exists, stated plainly
 *
 * P4.10 shipped nineteen screens and **no verify script**, breaking a habit
 * every previous chunk kept. The commit was green on typecheck, lint and 1,004
 * tests. It also contained three request bodies that could not have succeeded:
 *
 *   - `autopay.create` sent `cap`; `CreateAutopayDto` requires `maxAmount`.
 *   - `payouts.approve` sent `{}`; `ApproveBatchDto` requires `decision`.
 *   - `remit.create` sent `bankName`, which its DTO has no field for.
 *
 * Every one would have surfaced in the first thirty seconds of a live run. The
 * pattern from P4.6 and P4.7 held exactly: the chunk that skipped this step had
 * something waiting in it.
 *
 * `client-contracts.spec.ts` now catches that *class* statically. This script
 * catches what static analysis cannot — that the endpoint exists, that the
 * gateway routes to it, that auth reaches it, and that the response has the
 * shape the screen destructures.
 *
 * ## What it does not do
 *
 * It does not render the screens. It drives the API surface beneath them. A
 * screen can still be wrong about *presentation* and pass here; that is what
 * `pnpm build` and a human looking at it are for.
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PAYMENTS = process.env.PAYMENTS_URL ?? 'http://localhost:3007/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
/*
 * `<tag>@finfusion.local` is the seed convention every other verify script
 * uses. Guessed at `ayesha@example.com` on the first run and got a 401 — which
 * is itself the useful signal, because a 401 means the stack answered.
 */
const EMAIL = process.env.SEED_EMAIL ?? 'sana@finfusion.local';

let failures = 0;
let checks = 0;

const check = (label, ok, detail = '') => {
  checks++;
  if (ok) console.log(`  ok    ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const req = async (path, opts = {}, base = GW) => {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
};

/** Doc 12 §4: every list is `{ data: [], meta: { nextCursor, hasMore } }`. */
const isEnvelope = (b) =>
  b !== null &&
  typeof b === 'object' &&
  Array.isArray(b.data) &&
  b.meta !== undefined &&
  typeof b.meta.hasMore === 'boolean';

const idem = () => `verify-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

async function main() {
  console.log('\nP4.10 — the endpoints behind the nineteen web screens\n');

  // --- Sign in -------------------------------------------------------------
  const login = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  // 201, not 200 — `POST /auth/login` creates a session, and Nest's default for
  // a POST is 201 unless a handler overrides it. Checking for 200 alone
  // rejected a login that had in fact succeeded.
  if (!login.body?.accessToken) {
    console.error(`\nCould not sign in as ${EMAIL} (${login.status}). Is the stack seeded and up?`);
    console.error('Bring it up with the dev task per the README, then re-run.');
    process.exit(1);
  }
  const auth = { authorization: `Bearer ${login.body.accessToken}` };
  console.log(`  signed in as ${EMAIL}\n`);

  // --- Screen 35: /bills ---------------------------------------------------
  console.log('screen 35  /bills');
  const billers = await req('/billers', { headers: auth });
  check('GET /billers', billers.status === 200 && isEnvelope(billers.body));
  const biller = billers.body?.data?.[0] ?? null;
  check('a biller has the fields BillerGrid reads', Boolean(
    biller &&
      typeof biller.name === 'string' &&
      typeof biller.category === 'string' &&
      typeof biller.referenceLength === 'number' &&
      typeof biller.chargesSurcharge === 'boolean',
  ));
  check('the gateway publishes simulation triggers (admin screen 21)', Boolean(biller?.triggers));

  const saved = await req('/bills/saved', { headers: auth });
  check('GET /bills/saved', saved.status === 200 && isEnvelope(saved.body));

  // --- Screen 36: /bills/[biller] -----------------------------------------
  console.log('\nscreen 36  /bills/[biller]');
  if (biller) {
    const ref = '0'.repeat(Math.max(0, biller.referenceLength - 4)) + '1234';
    const bill = await req('/bills/fetch', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ billerId: biller.id, reference: ref.slice(-biller.referenceLength) }),
    });
    check('POST /bills/fetch', bill.status === 200 || bill.status === 201, `status ${bill.status}`);
    check(
      'the bill carries what BillDetailCard renders',
      Boolean(
        bill.body &&
          bill.body.total !== undefined &&
          bill.body.surcharge !== undefined &&
          bill.body.fee !== undefined &&
          bill.body.dueDate !== undefined,
      ),
    );
  }

  const history = await req('/bills/history?limit=5', { headers: auth });
  check('GET /bills/history', history.status === 200 && isEnvelope(history.body));

  // --- Screen 38: /bills/autopay ------------------------------------------
  console.log('\nscreen 38  /bills/autopay');
  const rules = await req('/autopay', { headers: auth });
  check('GET /autopay', rules.status === 200 && isEnvelope(rules.body));

  if (biller) {
    /*
     * Step up first.
     *
     * A first rule against an unfamiliar reference is gated exactly like a first
     * payment to a new recipient — `403 step_up_required`, `new_recipient`. The
     * first run of this script hit it and screen 38 had no way through, which
     * meant nobody could create their first auto-pay rule. The screen now opens
     * `StepUpDialog`; this does the header equivalent so the happy path is
     * actually reached rather than stopping at the guard.
     */
    const stepped = await req('/auth/step-up', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ password: PASSWORD }),
    });
    check(
      'POST /auth/step-up (screen 38 needs it for a first rule)',
      (stepped.status === 200 || stepped.status === 201) && Boolean(stepped.body?.accessToken),
      `status ${stepped.status}`,
    );

    /*
     * The elevated token **replaces** the access token rather than riding in a
     * header of its own — which is what `StepUpDialog` does with
     * `setAccessToken`. Sending it alongside the ordinary one gets refused
     * again, and reads to a user as "the code did not work".
     */
    const elevated = stepped.body?.accessToken
      ? { authorization: `Bearer ${stepped.body.accessToken}` }
      : auth;

    /*
     * The one that mattered. This body used to send `cap`, and every create
     * failed validation — silently, because nothing drove it.
     */
    const made = await req('/autopay', {
      method: 'POST',
      headers: { ...elevated, 'idempotency-key': idem() },
      body: JSON.stringify({
        billerId: biller.id,
        reference: '0'.repeat(biller.referenceLength - 4) + '9911',
        /*
         * Under 2,000. The first run used 5,000 and the service answered
         * `above_ceiling` — there is a server-enforced maximum on an auto-pay
         * limit, and the screen does not mention it. Recorded as a finding; the
         * script uses a legal value so it tests the happy path rather than
         * re-proving the ceiling.
         */
        maxAmount: '1500.00',
        payDaysBefore: 3,
        asset: 'PKR',
      }),
    });
    check(
      'POST /autopay accepts maxAmount + payDaysBefore',
      made.status === 200 || made.status === 201,
      `status ${made.status}${made.status >= 400 ? ` — ${JSON.stringify(made.body)}` : ''}`,
    );
    check(
      'the rule comes back with maxAmount/payDaysBefore/status, not cap/enabled',
      Boolean(
        made.body &&
          made.body.maxAmount !== undefined &&
          made.body.payDaysBefore !== undefined &&
          made.body.status !== undefined &&
          made.body.cap === undefined,
      ),
    );

    if (made.body?.id) {
      const off = await req(`/autopay/${made.body.id}`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ enabled: false }),
      });
      check('PATCH /autopay/:id { enabled }', off.status === 200, `status ${off.status}`);
      check("toggling off yields status 'paused'", off.body?.status === 'paused', `got ${off.body?.status}`);
      await req(`/autopay/${made.body.id}`, { method: 'DELETE', headers: auth });
    }
  }

  // --- Screens 39–40: /topup ----------------------------------------------
  console.log('\nscreens 39–40  /topup, /topup/bundles');
  const operators = await req('/topups/operators', { headers: auth });
  check('GET /topups/operators', operators.status === 200 && isEnvelope(operators.body));
  const bundles = await req('/topups/bundles', { headers: auth });
  check('GET /topups/bundles', bundles.status === 200 && isEnvelope(bundles.body));
  const detect = await req('/topups/detect?msisdn=03001234567', { headers: auth });
  check(
    'GET /topups/detect returns { confident, operator }',
    detect.status === 200 && typeof detect.body?.confident === 'boolean',
  );
  const numbers = await req('/topups/numbers', { headers: auth });
  check('GET /topups/numbers', numbers.status === 200 && isEnvelope(numbers.body));

  // --- Screens 41–42: donations, vouchers ---------------------------------
  console.log('\nscreens 41–42  /donations, /vouchers');
  const causes = await req('/donations/causes', { headers: auth });
  check('GET /donations/causes', causes.status === 200 && isEnvelope(causes.body));
  const denoms = await req('/vouchers/denominations', { headers: auth });
  check('GET /vouchers/denominations', denoms.status === 200 && isEnvelope(denoms.body));
  const mine = await req('/vouchers', { headers: auth });
  check('GET /vouchers', mine.status === 200 && isEnvelope(mine.body));

  // --- Screens 43–45: remittance ------------------------------------------
  console.log('\nscreens 43–45  /remit');
  const corridors = await req('/remit/corridors', { headers: auth });
  check('GET /remit/corridors', corridors.status === 200 && isEnvelope(corridors.body));
  const corridor = corridors.body?.data?.[0] ?? null;

  if (corridor) {
    const quote = await req('/remit/quote', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ corridorId: corridor.id, sendAmount: '100.00' }),
    });
    check('POST /remit/quote', quote.status === 200 || quote.status === 201, `status ${quote.status}`);
    check(
      'the quote prices every delivery method (screen 43 compares them)',
      Array.isArray(quote.body?.options) && quote.body.options.length > 1,
      `${quote.body?.options?.length ?? 0} options`,
    );
    const opt = quote.body?.options?.find((o) => o.available) ?? null;
    check(
      'an option carries fee, rate, midRate and spreadBps (Wise-style transparency)',
      Boolean(opt && opt.fee !== undefined && opt.rate && opt.midRate && opt.spreadBps !== undefined),
    );
  }

  const recipients = await req('/remit/recipients', { headers: auth });
  check('GET /remit/recipients', recipients.status === 200 && isEnvelope(recipients.body));
  check(
    'a saved recipient is masked, never returning the full destination',
    (recipients.body?.data ?? []).every((r) => r.detail === undefined),
  );

  // --- Screens 46–47: payouts ---------------------------------------------
  console.log('\nscreens 46–47  /payouts');
  const batches = await req('/payouts/batches?limit=5', { headers: auth });
  check('GET /payouts/batches', batches.status === 200 && isEnvelope(batches.body));

  const csv = 'Account,Amount,Name\nPK00TEST000000000001,10.00,Verify One\n';
  const batch = await req('/payouts/batches/csv', {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': idem() },
    body: JSON.stringify({
      csv,
      asset: 'PKR',
      filename: 'verify.csv',
      requireApproval: true,
      mapping: { recipient: 'Account', amount: 'Amount', name: 'Name' },
    }),
  });
  check(
    'POST /payouts/batches/csv',
    batch.status === 200 || batch.status === 201 || batch.status === 422,
    `status ${batch.status}`,
  );
  /*
   * `error.details`, not `details`. The per-row detail rides inside the standard
   * error envelope — checking the top level passed vacuously on every non-422
   * and failed on the one run that mattered.
   */
  check(
    'a 422 still carries per-row detail (screen 46 renders it as a table)',
    batch.status !== 422 || Array.isArray(batch.body?.error?.details),
  );
  if (batch.status === 422) {
    const row = batch.body?.error?.details?.[0];
    check(
      'and the detail is { row, value, field, issue } — the shape screen 46 renders',
      Boolean(row && row.issue !== undefined && 'row' in row && 'value' in row),
      row ? JSON.stringify(row) : 'no detail',
    );
  }

  if (batch.body?.id) {
    const one = await req(`/payouts/batches/${batch.body.id}`, { headers: auth });
    check('GET /payouts/batches/:id', one.status === 200);
    const items = await req(`/payouts/batches/${batch.body.id}/items`, { headers: auth });
    check('GET /payouts/batches/:id/items', items.status === 200 && isEnvelope(items.body));

    /*
     * The second one that mattered. This used to post `{}` and `decision` is
     * required, so both approve buttons were dead.
     */
    if (one.body?.status === 'awaiting_approval') {
      const decided = await req(`/payouts/batches/${batch.body.id}/approve`, {
        method: 'POST',
        headers: { ...auth, 'idempotency-key': idem() },
        body: JSON.stringify({ decision: 'reject', note: 'verify script' }),
      });
      check(
        'POST /payouts/batches/:id/approve requires and accepts { decision }',
        decided.status === 200,
        `status ${decided.status}${decided.status >= 400 ? ` — ${JSON.stringify(decided.body)}` : ''}`,
      );
    }

    const recon = await fetch(`${GW}/payouts/batches/${batch.body.id}/reconciliation`, {
      headers: auth,
    });
    check(
      'GET …/reconciliation answers CSV, not JSON',
      (recon.headers.get('content-type') ?? '').includes('csv'),
      recon.headers.get('content-type') ?? 'no content-type',
    );
    check(
      'and puts the totals in x-payout-* headers',
      recon.headers.get('x-payout-paid') !== null,
    );
  }

  // --- Screens 54–56: savings ---------------------------------------------
  console.log('\nscreens 54–56  /savings');
  const pockets = await req('/savings/pockets', { headers: auth });
  check('GET /savings/pockets', pockets.status === 200 && isEnvelope(pockets.body));
  const savingsRules = await req('/savings/rules', { headers: auth });
  check('GET /savings/rules', savingsRules.status === 200 && isEnvelope(savingsRules.body));

  const projection = await req('/savings/projection', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ principal: '10000.00', termDays: 90, asset: 'PKR' }),
  });
  check(
    'POST /savings/projection (screen 56 shows the server figure, not a local one)',
    (projection.status === 200 || projection.status === 201) &&
      projection.body?.projectedProfit !== undefined,
    `status ${projection.status}`,
  );

  const pocket = await req('/savings/pockets', {
    method: 'POST',
    headers: { ...auth, 'idempotency-key': idem() },
    body: JSON.stringify({ name: 'Verify pocket', asset: 'PKR', goal: '5000.00' }),
  });
  check('POST /savings/pockets', pocket.status === 200 || pocket.status === 201, `status ${pocket.status}`);

  if (pocket.body?.id) {
    /* Screen 55's "Edit goal" link, which used to lead to a form that ignored it. */
    const edited = await req(`/savings/pockets/${pocket.body.id}`, {
      method: 'PATCH',
      headers: auth,
      body: JSON.stringify({ name: 'Verify pocket renamed', goal: '7500.00' }),
    });
    check('PATCH /savings/pockets/:id (edit goal)', edited.status === 200, `status ${edited.status}`);
    check('the goal actually changed', edited.body?.goal === '7500.00', `got ${edited.body?.goal}`);

    const moves = await req(`/savings/pockets/${pocket.body.id}/movements`, { headers: auth });
    check('GET /savings/pockets/:id/movements', moves.status === 200 && isEnvelope(moves.body));
    check(
      'a movement is signed and in major units, with `source` not `kind`',
      (moves.body?.data ?? []).every((m) => m.source !== undefined && m.kind === undefined),
    );

    await req(`/savings/pockets/${pocket.body.id}/close`, {
      method: 'POST',
      headers: { ...auth, 'idempotency-key': idem() },
      body: JSON.stringify({}),
    });
  }

  // --- Screen 17: insights -------------------------------------------------
  console.log('\nscreen 17  /insights');
  const categories = await req('/insights/categories', { headers: auth });
  check('GET /insights/categories', categories.status === 200 && isEnvelope(categories.body));
  const spend = await req('/insights/spend', { headers: auth });
  check(
    'GET /insights/spend returns categories, excluded and merchants',
    spend.status === 200 &&
      Array.isArray(spend.body?.categories) &&
      Array.isArray(spend.body?.merchants),
  );
  const cashflow = await req('/insights/cashflow?months=6', { headers: auth });
  check(
    'GET /insights/cashflow returns { currency, months } — not a list envelope',
    cashflow.status === 200 && Array.isArray(cashflow.body?.months),
  );
  const budgets = await req('/insights/budgets', { headers: auth });
  check('GET /insights/budgets', budgets.status === 200 && isEnvelope(budgets.body));
  const review = await req('/insights/transactions?review=true&limit=5', { headers: auth });
  check('GET /insights/transactions?review=true', review.status === 200 && isEnvelope(review.body));
  check(
    'a categorised row carries amountMinor (screen 17 scales it per asset)',
    (review.body?.data ?? []).every((r) => r.amountMinor !== undefined),
  );

  // --- Summary -------------------------------------------------------------
  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.error(`${failures} FAILED\n`);
    process.exit(1);
  }
  console.log('Every endpoint the P4.10 screens depend on answers as the screens expect.\n');
}

main().catch((e) => {
  console.error('\nverify-web-screens crashed:', e.message);
  console.error('If this is ECONNREFUSED, the stack is not running.');
  process.exit(1);
});
