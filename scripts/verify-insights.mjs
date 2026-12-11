/**
 * Live check for P4.9 — budgeting analytics, through the gateway.
 *
 *   node scripts/verify-insights.mjs
 *
 * The integration suite proves the aggregates against rows written by hand.
 * This proves what that cannot: that `/insights` resolves through the
 * **gateway**, that a real payment made now is categorised by the relay without
 * anybody asking it to, that the donut excludes money moved into savings, that
 * a correction survives a re-run, and that a budget knows how much of it is
 * left.
 *
 * Every chunk that skipped this step had something waiting in it. P4.8's first
 * run found a route that returned 500 whenever it succeeded.
 */
import { freshUser, stepUp, uniqueTag } from './lib/fresh-user.mjs';
import { gatewayApi, paymentsApi } from './ports.mjs';

/*
 * Both through `ports.mjs`, not literals. The gateway resolver normalises the
 * `/api/v1` suffix, which a bare `process.env.GATEWAY_URL ?? …` does not — the
 * trap that cost four walks in the first P5.10 battery. The payments URL follows
 * `.ports.json`, so this walk keeps working on a machine where Windows reserved
 * 3007 and `restart-all.ps1` relocated the service.
 */
const GW = gatewayApi();
const PAYMENTS = paymentsApi();
const INTERNAL_KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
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
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
};

const idem = (p) => ({
  'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
});

/**
 * Drives the relay until it has nothing left, the way the savings walk does.
 *
 * Categorisation happens in the relay, so waiting on a timer here would make
 * this check depend on how much unrelated work happens to be queued — which is
 * exactly the flake P4.8's walk hit and P4.8's audit fixed by adding this route.
 */
const drain = async (passes = 200) => {
  for (let i = 0; i < passes; i++) {
    const { body } = await req(
      '/internal/outbox/drain',
      { method: 'POST', headers: { 'x-internal-key': INTERNAL_KEY } },
      PAYMENTS,
    );
    if (!body || Number(body.pending) === 0) return;
  }
};

const stopIfLimited = (res, what) => {
  const err = res.body?.error;
  if (err?.code === 'limit_exceeded') {
    console.log(
      `\nStopped: ${what} hit a tier or velocity limit — "${err.message ?? err.code}".\n` +
        'This walk moves real money and shares the rolling window with every other\n' +
        'verification script. Wait for it to roll, or run against an account with\n' +
        'headroom.\n',
    );
    process.exit(2);
  }
};

const main = async () => {
  console.log('\nP4.9 — budgeting analytics (live, through the gateway)\n');

  /*
   * A payer and a payee this walk created — the sixth walk to need it.
   *
   * It used to sign in as `ayesha@`, with a comment reasoning about which other
   * walks also spent her money. It was not on the list when the other five were
   * converted because it still had enough when they ran out: the seeded wallets
   * drain at different rates, so the failure arrives one walk at a time and
   * looks like a different bug each time. This one surfaced in P5.10's closing
   * battery as
   *
   *     FAIL a savings deposit was made — status 422
   *
   * with `verify-savings.mjs` passing two lines above it — which reads like a
   * regression in insights and was an empty wallet.
   *
   * Nothing here needs another walk's history. Every assertion is about the
   * 3.00 payment and the 9.00 pocket this script makes, and the donut arithmetic
   * ("shares add up to 100", "savings is excluded, not dropped") is *cleaner* on
   * an account whose only history is what the walk put there.
   *
   * Both accounts claim a tag, which is also what guarantees `/profile` has a
   * row to identify the payer by.
   */
  console.log('  setting up a payer and a payee…');
  const payer = await freshUser({ prefix: 'insights-from', tag: uniqueTag('insfrom'), minUsd: 50 });
  const payee = await freshUser({ prefix: 'insights-to', tag: uniqueTag('insto') });
  const H = await stepUp(payer);
  const me = (await req('/profile', { headers: H })).body?.data?.[0];
  const userId = me?.ownerUserId;
  check('signed in and identified', Boolean(userId), userId ?? 'no ownerUserId on /profile');
  if (!userId) process.exit(2);

  // --- The catalogue ----------------------------------------------------------

  const cats = await req('/insights/categories', { headers: H });
  check('GET /insights/categories resolves through the gateway', cats.status === 200,
    `status ${cats.status}`);
  const catalogue = cats.body?.data ?? [];
  check('the categories are seeded', catalogue.length > 15, `${catalogue.length} categories`);
  check('every category is bilingual',
    catalogue.every((c) => c.label && c.labelUr && c.label !== c.labelUr),
    catalogue.find((c) => !c.labelUr)?.slug ?? 'all translated');
  check('savings is marked as not spending',
    catalogue.find((c) => c.slug === 'savings')?.isSpending === false);

  // --- A real movement, categorised by the relay ------------------------------

  const recipient = (
    await req(`/payments/resolve?handle=${encodeURIComponent(payee.handle)}`, {
      headers: H,
    })
  ).body;
  check('resolved a recipient', Boolean(recipient?.tag), recipient?.displayName ?? recipient?.tag ?? 'not found');

  const send = await req('/payments/p2p', {
    method: 'POST',
    headers: { ...H, ...idem('insights-send') },
    body: JSON.stringify({ to: payee.handle, asset: 'USD', amount: '3.00', note: 'groceries' }),
  });
  stopIfLimited(send, 'the categorised payment');
  check('a payment went, to be categorised', send.status === 201 || send.status === 200,
    `status ${send.status}`);
  const paymentId = send.body?.id ?? send.body?.paymentId;

  await drain();

  const txs = await req('/insights/transactions?limit=100', { headers: H });
  check('GET /insights/transactions resolves', txs.status === 200, `status ${txs.status}`);
  const mine = (txs.body?.data ?? []).find((t) => t.id === paymentId);
  check('the relay categorised the payment without being asked', Boolean(mine),
    mine ? `${mine.category} (${mine.source}, ${mine.confidence})` : 'not categorised within 200 passes');
  if (mine) {
    check('and it read the note rather than guessing', mine.category === 'shopping',
      `category ${mine.category}`);
    check('the reason is recorded, not just the slug', Boolean(mine.reason), mine.reason ?? '');
  }

  // --- Savings is not spending ------------------------------------------------

  const pocket = await req('/savings/pockets', {
    method: 'POST',
    headers: { ...H, ...idem('insights-pocket') },
    body: JSON.stringify({ name: `Insights ${Date.now()}`, asset: 'USD', openingDeposit: '9.00' }),
  });
  stopIfLimited(pocket, 'the savings deposit');
  check('a savings deposit was made', pocket.status === 201, `status ${pocket.status}`);
  await drain();

  const spendBefore = await req('/insights/spend', { headers: H });
  check('GET /insights/spend resolves through the gateway', spendBefore.status === 200,
    `status ${spendBefore.status}`);

  const donut = spendBefore.body;
  const savingsInDonut = (donut?.categories ?? []).find((c) => c.slug === 'savings');
  check('money moved into savings is not counted as spending', !savingsInDonut,
    savingsInDonut ? `savings appeared in the donut at ${savingsInDonut.total}` : '');
  check('but it is reported as excluded rather than dropped',
    (donut?.excluded ?? []).some((e) => e.slug === 'savings' && Number(e.total) > 0),
    JSON.stringify(donut?.excluded ?? []));

  check('the category shares add up to 100',
    donut.categories.length === 0 ||
      Math.abs(donut.categories.reduce((s, c) => s + c.share, 0) - 100) < 0.5,
    `${donut.categories.reduce((s, c) => s + c.share, 0)}`);
  check('a merchant breakdown came back', Array.isArray(donut?.merchants),
    `${(donut?.merchants ?? []).length} counterparties`);

  // --- Cashflow ----------------------------------------------------------------

  const flow = await req('/insights/cashflow?months=3', { headers: H });
  check('GET /insights/cashflow resolves through the gateway', flow.status === 200,
    `status ${flow.status}`);
  check('it returns exactly the months asked for', flow.body?.months?.length === 3,
    `${flow.body?.months?.length} months`);
  check('months with no movement are filled in, not skipped',
    (flow.body?.months ?? []).every((m) => /^\d{4}-\d{2}$/.test(m.month)),
    JSON.stringify((flow.body?.months ?? []).map((m) => m.month)));

  const current = flow.body?.months?.at(-1);
  check('out is at least what was spent, because savings sits between them',
    current && Number(current.out) >= Number(current.spent),
    current ? `out ${current.out}, spent ${current.spent}` : 'no current month');

  // --- A correction wins ------------------------------------------------------

  if (mine) {
    const fixed = await req(`/insights/transactions/${mine.kind}/${mine.id}`, {
      method: 'PATCH',
      headers: H,
      body: JSON.stringify({ category: 'education' }),
    });
    check('a movement can be recategorised', fixed.status === 200, `status ${fixed.status}`);
    check('and the correction is marked as the user’s', fixed.body?.source === 'manual',
      fixed.body?.source);

    // Re-run everything the relay would do. The correction must survive it.
    await req(
      '/internal/insights/backfill',
      {
        method: 'POST',
        headers: { 'x-internal-key': INTERNAL_KEY },
        body: JSON.stringify({ userId, limit: 200 }),
      },
      PAYMENTS,
    );

    const after = await req('/insights/transactions?limit=100', { headers: H });
    const again = (after.body?.data ?? []).find((t) => t.id === mine.id);
    check('a re-run does not overwrite the user’s correction', again?.category === 'education',
      `${again?.category} (${again?.source})`);
  }

  // --- Budgets -----------------------------------------------------------------

  /*
   * Budgeted on `education`, which is where the payment was just moved to.
   *
   * The first version budgeted `shopping` — the category the payment had before
   * the correction — and reported `spent 0.00`. Every assertion passed and the
   * spend-against-budget join was never exercised, which is a check that looks
   * like proof and is not. Budgeting the category the money is actually in is
   * the difference.
   */
  const set = await req('/insights/budgets', {
    method: 'PUT',
    headers: H,
    body: JSON.stringify({ category: 'education', asset: 'USD', amount: '100.00' }),
  });
  check('a budget can be set', set.status === 200, `status ${set.status}`);
  check('it counts real spend against the cap', Number(set.body?.spent ?? 0) > 0,
    `amount ${set.body?.amount}, spent ${set.body?.spent}, remaining ${set.body?.remaining}`);
  // The detail reads the same whether it passes or fails, so a green line does
  // not print "!=" and look like a failure to anyone skimming the output.
  check('and the remainder is the difference',
    Number(set.body?.amount) - Number(set.body?.spent) === Number(set.body?.remaining),
    `${set.body?.amount} - ${set.body?.spent} vs ${set.body?.remaining}`);
  check('with a percentage the UI can draw',
    set.body?.usedPercent > 0 && set.body?.overBudget === false,
    `${set.body?.usedPercent}% used`);

  const twice = await req('/insights/budgets', {
    method: 'PUT',
    headers: H,
    body: JSON.stringify({ category: 'education', asset: 'USD', amount: '120.00' }),
  });
  const list = await req('/insights/budgets', { headers: H });
  const budgeted = (list.body?.data ?? []).filter((b) => b.category === 'education');
  check('setting it twice replaces rather than duplicates', budgeted.length === 1,
    `${budgeted.length} budgets for education`);
  check('and the second value stuck', budgeted[0]?.amount === '120.00', budgeted[0]?.amount);
  void twice;

  const refused = await req('/insights/budgets', {
    method: 'PUT',
    headers: H,
    body: JSON.stringify({ category: 'savings', asset: 'USD', amount: '50.00' }),
  });
  check('a budget on a non-spending category is refused', refused.status === 400,
    `status ${refused.status}`);

  if (budgeted[0]?.id) {
    const gone = await req(`/insights/budgets/${budgeted[0].id}`, { method: 'DELETE', headers: H });
    check('a budget can be removed', gone.status === 204, `status ${gone.status}`);
    const left = await req('/insights/budgets', { headers: H });
    check('and it is really gone',
      !(left.body?.data ?? []).some((b) => b.id === budgeted[0].id));
  }

  // --- The internal route is not open ------------------------------------------

  const noKey = await req(
    '/internal/insights/backfill',
    { method: 'POST', body: JSON.stringify({ userId }) },
    PAYMENTS,
  );
  check('the backfill route refuses a call with no internal key', noKey.status === 401,
    `status ${noKey.status}`);

  console.log(
    failures === 0 ? '\nAll insights checks passed.\n' : `\n${failures} insights check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(`\nverify-insights crashed: ${e.message}\n`);
  process.exit(1);
});
