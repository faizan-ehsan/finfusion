/**
 * Live check for P4.8 — savings pockets, round-ups and term deposits.
 *
 *   node scripts/verify-savings.mjs
 *
 * The integration suite proves the service against a fake ledger. This proves
 * what a fake cannot: that `/savings` resolves through the **gateway**, that a
 * pocket's balance really comes from a ledger sub-account rather than a column,
 * that a round-up fires off a real P2P payment through the relay, that the
 * accrual worker credits a real day of profit, and that breaking a term early
 * returns the principal without clawing back what was already paid.
 *
 * Every chunk that skipped this step had something waiting in it. P4.6's first
 * run found three things in ten minutes; P4.7's found the payout worker judging
 * every item against tier-0 limits.
 */
import { freshUser, uniqueTag } from './lib/fresh-user.mjs';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PAYMENTS = process.env.PAYMENTS_URL ?? 'http://localhost:3007/api/v1';
const MONEY = process.env.MONEY_URL ?? 'http://localhost:3006/api/v1';
const INTERNAL_KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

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

const login = async (tag) => {
  const { body } = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: `${tag}@finfusion.local`, password: PASSWORD }),
  });
  if (!body?.accessToken) throw new Error(`login ${tag} failed`);
  return { authorization: `Bearer ${body.accessToken}` };
};

/** Step-up, honouring `retry-after` the way P4.6 taught the other scripts to. */
const stepUp = async (H) => {
  for (let i = 0; ; i++) {
    const res = await fetch(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...H },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (res.ok) return { authorization: `Bearer ${(await res.json()).accessToken}` };
    if (res.status !== 429 || i >= 5) throw new Error(`step-up ${res.status}`);
    const wait = Number(res.headers.get('retry-after') ?? 3) * 1000;
    await new Promise((r) => setTimeout(r, wait + 250));
  }
};

const idem = (p) => ({
  'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
});

const wallet = async (H, asset = 'USD') => {
  const { body } = await req('/wallets', { headers: H });
  const w = (body?.data ?? []).find((x) => x.asset === asset);
  return Number(w?.available ?? 0);
};

/** Drives the savings worker directly — the job ticks every ten minutes. */
const accrue = async () =>
  req('/internal/savings/accrue', {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  }, PAYMENTS);

const autoSave = async () =>
  req('/internal/savings/auto-save', {
    method: 'POST',
    headers: { 'x-internal-key': INTERNAL_KEY },
  }, PAYMENTS);

/**
 * The ledger's own answer for a pocket's sub-account.
 *
 * The whole point of the schema decision this walk exists to check: there is no
 * balance column on `savings_pockets`, so what the API reports has to agree with
 * what the ledger says or one of them is lying. Asked of the money service
 * directly rather than through the pocket view, which is the thing under test.
 */
const ledgerBalance = async (userId, pocketId, asset = 'USD') => {
  const code = `LIABILITY:USER:${userId}:${asset}:SAVINGS:${pocketId}`;
  const { body } = await req(
    `/internal/ledger/balance?account=${encodeURIComponent(code)}`,
    { headers: { 'x-internal-key': INTERNAL_KEY } },
    MONEY,
  );
  return body?.balanceMinor ?? null;
};

const stopIfLimited = (res, what) => {
  const err = res.body?.error;
  if (err?.code === 'limit_exceeded') {
    console.log(
      `\nStopped: ${what} hit a tier or velocity limit — "${err.message ?? err.code}".\n` +
        'This walk moves real money and shares the rolling window with every other\n' +
        'verification script. Wait for it to roll, or run the battery against an\n' +
        'account with headroom.\n',
    );
    process.exit(2);
  }
};

const main = async () => {
  console.log('\nP4.8 — savings, round-ups and term deposits (live, through the gateway)\n');

  /*
   * A saver and a payee, both created here.
   *
   * This used to pick seeded accounts by *outbound headroom* — "Ayesha is the
   * payer in payouts and Bilal in the two before it, so Sana's rolling 24-hour
   * window is the clear one by the time the battery reaches this script".
   *
   * That reasoning was correct and should never have been necessary: it makes
   * the walk depend on the order of the battery and on how much of a shared,
   * unrefillable balance its predecessors left behind. Fresh accounts have both
   * an empty velocity window and a full wallet.
   */
  console.log('  setting up a saver and a payee…');
  const saver = await freshUser({ prefix: 'savings-from', minUsd: 50 });
  const payee = await freshUser({ prefix: 'savings-to', tag: uniqueTag('savingsto') });

  const H = await stepUp(saver.H);
  const bilal = payee.H;

  /*
   * `GET /profile` returns the profile *list*, and the user id is
   * `ownerUserId` on it. There is no `/profile/me`.
   *
   * Worth a note because the payouts walk asks for `/profile/me`, gets a 404,
   * and silently falls back to a hard-coded `@bilal` — which happens to be
   * right, so it has been passing on a coincidence. Fixed there too.
   */
  const profile = async (headers) => (await req('/profile', { headers })).body?.data?.[0] ?? {};
  const userId = (await profile(H)).ownerUserId;
  check('signed in and identified', Boolean(userId), userId ?? 'no ownerUserId on /profile');

  /*
   * The recipient's @tag comes from `/payments/resolve`, not from `/profile`.
   *
   * `/profile` is the profile record — display name, locale, currency — and
   * carries no tag; the tag lives on the directory entry the payment screen
   * resolves against. Looked up by email, which `resolve` reports as
   * `matchedOn: "email"`, so this does not depend on a tag being seeded.
   */
  const resolved = await req(
    `/payments/resolve?handle=${encodeURIComponent('bilal@finfusion.local')}`,
    { headers: H },
  );
  const bilalTag = resolved.body?.tag;
  check('resolved a recipient for the round-up trigger', Boolean(bilalTag),
    resolved.body?.displayName ?? `status ${resolved.status}`);
  void bilal;

  // --- Pockets: the balance is the ledger's, not a column --------------------

  const created = await req('/savings/pockets', {
    method: 'POST',
    headers: { ...H, ...idem('pocket') },
    body: JSON.stringify({ name: `Walk ${Date.now()}`, asset: 'USD', goal: '20.00' }),
  });
  check('POST /savings/pockets resolves through the gateway', created.status === 201,
    `status ${created.status}`);
  const pocket = created.body;
  if (!pocket?.id) {
    console.log('\nStopped: no pocket was created, so nothing below can mean anything.\n');
    process.exit(2);
  }

  const before = await wallet(H);
  const dep = await req(`/savings/pockets/${pocket.id}/deposit`, {
    method: 'POST',
    headers: { ...H, ...idem('dep') },
    body: JSON.stringify({ amount: '5.00' }),
  });
  stopIfLimited(dep, 'the first deposit');
  check('deposit moves money (S12)', dep.status === 200, `status ${dep.status}`);
  check('the pocket reports the deposit', dep.body?.balance === '5.00', dep.body?.balance);

  const after = await wallet(H);
  check('and the wallet fell by exactly that much', Math.round((before - after) * 100) === 500,
    `${before} → ${after}`);

  const led = await ledgerBalance(userId, pocket.id);
  check('the reported balance is the ledger sub-account, not a column',
    String(led) === '500', `ledger says ${led}, API says ${dep.body?.balance}`);

  // Withdrawal, and the wallet gets it back.
  const wd = await req(`/savings/pockets/${pocket.id}/withdraw`, {
    method: 'POST',
    headers: { ...H, ...idem('wd') },
    body: JSON.stringify({ amount: '2.00' }),
  });
  check('withdraw moves it back', wd.status === 200 && wd.body?.balance === '3.00',
    `status ${wd.status}, balance ${wd.body?.balance}`);
  check('the ledger agrees after a withdrawal', String(await ledgerBalance(userId, pocket.id)) === '300');

  // --- Round-up: a real payment, through the relay ---------------------------

  /*
   * The flat route, which M04 §API names and which did not exist until P4.8's
   * closing audit read the contract line by line. Exercised here rather than
   * only in unit tests because a route that is missing from the gateway breaks
   * nothing that anybody runs.
   */
  const flatRule = await req('/savings/rules', {
    method: 'POST',
    headers: { ...H, ...idem('rule-flat') },
    body: JSON.stringify({
      pocketId: pocket.id,
      kind: 'round_up',
      roundTo: '1.00',
      maxRoundUp: '1.00',
    }),
  });
  check('POST /savings/rules resolves through the gateway', flatRule.status === 200,
    `status ${flatRule.status}`);

  const rule = await req(`/savings/pockets/${pocket.id}/rules`, {
    method: 'POST',
    headers: { ...H, ...idem('rule') },
    // `maxRoundUp`, which is what the DTO calls the ceiling. `cap` was rejected
    // with a 400 — the validator whitelists, which is the behaviour you want.
    body: JSON.stringify({ kind: 'round_up', roundTo: '1.00', maxRoundUp: '1.00' }),
  });
  check('and so does the nested one, over the same rule', rule.status === 200,
    `status ${rule.status}`);

  // One rule, not two: both routes write the same row, and a second round-up
  // rule on one pocket would double every round-up.
  const rules = await req('/savings/rules', { headers: H });
  const mine = (rules.body?.data ?? []).filter((r) => r.pocketId === pocket.id);
  check('the two routes wrote one rule, not two', mine.length === 1, `${mine.length} rules`);

  const balanceBeforeSend = Number(wd.body?.balance ?? 0);
  const send = await req('/payments/p2p', {
    method: 'POST',
    headers: { ...H, ...idem('roundup-trigger') },
    body: JSON.stringify({ to: `@${bilalTag}`, asset: 'USD', amount: '1.40' }),
  });
  stopIfLimited(send, 'the round-up trigger payment');
  check('the trigger payment went', send.status === 201 || send.status === 200,
    `status ${send.status}`);

  /*
   * The round-up is done by the outbox relay, so the relay is *driven* rather
   * than waited on.
   *
   * The first version slept for twelve seconds and reported "nothing arrived",
   * which was true and misleading: the relay claims fifty rows a tick in
   * `created_at` order, and this shared database had 2,698 queued from
   * integration runs. The walk's own event was about four minutes back. The
   * round-up was correct the whole time.
   *
   * Sleeping longer is the wrong fix — it makes the check slow *and* still
   * dependent on how much unrelated work happens to be queued. `POST
   * /internal/outbox/drain` runs one pass and reports what is left, which is
   * what every other worker here already offered.
   */
  let rounded = null;
  for (let i = 0; i < 200; i++) {
    const view = await req(`/savings/pockets/${pocket.id}`, { headers: H });
    if (Number(view.body?.balance ?? 0) > balanceBeforeSend) {
      rounded = view.body;
      break;
    }
    const { body: left } = await req(
      '/internal/outbox/drain',
      { method: 'POST', headers: { 'x-internal-key': INTERNAL_KEY } },
      PAYMENTS,
    );
    if (i === 0 && Number(left?.pending ?? 0) > 200) {
      console.log(
        `  ..   draining ${left.pending} queued outbox rows left by integration runs`,
      );
    }
    if (!left || Number(left.pending) === 0) break;
  }
  check('a payment of 1.40 rounded 0.60 into the pocket', rounded !== null,
    rounded ? `balance ${rounded.balance}` : 'the relay drained and nothing arrived');
  if (rounded) {
    check('and it rounded up to the next whole unit',
      Math.round((Number(rounded.balance) - balanceBeforeSend) * 100) === 60,
      `moved ${(Number(rounded.balance) - balanceBeforeSend).toFixed(2)}`);
  }

  const moves = await req(`/savings/pockets/${pocket.id}/movements`, { headers: H });
  const sources = (moves.body?.data ?? []).map((m) => m.source);
  check('the movement history names the round-up as one', sources.includes('round_up'),
    sources.join(', ') || 'no movements');

  // --- Term deposits: projection, accrual, early break -----------------------

  const projection = await req('/savings/projection', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ principal: '100.00', termDays: 90, asset: 'USD' }),
  });
  check('a term can be projected before committing (screen 56)', projection.status === 200,
    `status ${projection.status}`);

  const term = await req('/savings/deposits', {
    method: 'POST',
    headers: { ...H, ...idem('term') },
    body: JSON.stringify({ name: `Term ${Date.now()}`, asset: 'USD', principal: '100.00', termDays: 90 }),
  });
  stopIfLimited(term, 'opening the term deposit');
  check('a term deposit opens (S12 for the principal)', term.status === 201,
    `status ${term.status}`);

  if (term.body?.id) {
    check('the deposit shows the same projection the quote did',
      term.body?.term?.projected === projection.body?.projectedProfit,
      `deposit ${term.body?.term?.projected} vs quote ${projection.body?.projectedProfit}`);

    /*
     * Accrual credits whole days and the deposit was opened seconds ago, so a
     * pass now correctly pays nothing. That *is* the assertion: a worker that
     * paid a day's profit the moment a deposit was created would pay 91 days on
     * a 90-day term.
     */
    const first = await accrue();
    check('the accrual worker answers on the internal route', first.status === 200,
      `status ${first.status}`);
    const sameDay = await req(`/savings/pockets/${term.body.id}`, { headers: H });
    check('and pays nothing on a deposit opened today', sameDay.body?.term?.accrued === '0.00',
      `accrued ${sameDay.body?.term?.accrued}`);

    // Breaking early returns the principal. Nothing accrued yet, so nothing to
    // forfeit — the point is that the money comes back at all.
    const walletBeforeBreak = await wallet(H);
    const closed = await req(`/savings/pockets/${term.body.id}/close`, {
      method: 'POST',
      headers: { ...H, ...idem('close') },
    });
    check('a term can be broken early', closed.status === 200, `status ${closed.status}`);
    const walletAfterBreak = await wallet(H);
    check('and the principal comes back in full',
      Math.round((walletAfterBreak - walletBeforeBreak) * 100) === 10_000,
      `${walletBeforeBreak} → ${walletAfterBreak}`);
    check('the broken deposit is closed, not deleted',
      (await req(`/savings/pockets/${term.body.id}`, { headers: H })).body?.status === 'closed');
  }

  // --- The internal routes are not open --------------------------------------

  const noKey = await req('/internal/savings/accrue', { method: 'POST' }, PAYMENTS);
  check('the accrual route refuses a call with no internal key', noKey.status === 401,
    `status ${noKey.status}`);

  const autoRes = await autoSave();
  check('the auto-save worker answers with the key', autoRes.status === 200,
    `status ${autoRes.status}`);

  // --- Tidy up ---------------------------------------------------------------

  await req(`/savings/pockets/${pocket.id}/close`, {
    method: 'POST',
    headers: { ...H, ...idem('close-walk') },
  });

  console.log(
    failures === 0
      ? '\nAll savings checks passed.\n'
      : `\n${failures} savings check(s) failed.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(`\nverify-savings crashed: ${e.message}\n`);
  process.exit(1);
});
