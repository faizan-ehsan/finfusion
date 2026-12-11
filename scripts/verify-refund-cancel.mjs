/**
 * Live check for the two money-moving endpoints added to close P3.9:
 * `POST /payments/:id/refund` and `POST /transfers/:id/cancel`.
 *
 *   node scripts/verify-refund-cancel.mjs
 *
 * The unit tests cover the service. This covers the *route* — that the paths
 * resolve through the gateway, that `POST /transfers/:id/cancel` does not get
 * swallowed by `POST /transfers/bank`, and that the money really lands back in
 * the wallet where a human would look for it.
 */
import { freshUser, uniqueTag } from './lib/fresh-user.mjs';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const req = async (path, opts = {}) => {
  const res = await fetch(`${GW}${path}`, {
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
  return { status: res.status, body };
};

const login = async (tag) => {
  const { body } = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: `${tag}@finfusion.local`, password: PASSWORD }),
  });
  return { authorization: `Bearer ${body.accessToken}` };
};

const stepUp = async (H) => {
  for (let i = 0; ; i++) {
    const { status, body } = await req('/auth/step-up', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (status < 400) return { authorization: `Bearer ${body.accessToken}` };
    if (status !== 429 || i >= 4) throw new Error(`step-up ${status}`);
    if (i === 0) console.log('  (step-up throttled — waiting out the window)');
    await new Promise((r) => setTimeout(r, 20_000));
  }
};

const usd = async (H) => {
  const { body } = await req('/wallets', { headers: H });
  return Number((body.data ?? []).find((w) => w.asset === 'USD')?.available ?? 0);
};

const validIban = (bank, account) => {
  const bban = `${bank}${account}`;
  const digits = `${bban}PK00`
    .split('')
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join('');
  let rem = 0;
  for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  return `PK${String(98 - rem).padStart(2, '0')}${bban}`;
};

const key = (p) => `vrc-${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Stops the walk when the step that sets it up did not work.
 *
 * Without this, a refused *setup* call leaves `body.id` undefined, the next
 * request goes to `/transfers/undefined/cancel`, and the script reports a
 * cascade of 500s. That is exactly what happened after the P4.5 walks exhausted
 * the twenty-movements-an-hour velocity budget: eight failures and an
 * "Unhandled exception" in the service log, all of it downstream of one 422
 * that the script never mentioned.
 *
 * A limit doing its job should read as a limit doing its job. A verification
 * script that turns one into a mystery teaches you to distrust it, which costs
 * more than the script is worth.
 */
const mustSucceed = (label, res) => {
  const ok = res.status >= 200 && res.status < 300;
  if (ok) return res;
  const code = res.body?.error?.code;
  console.log(`\n  cannot continue — ${label} returned ${res.status}`);
  console.log(`  ${res.body?.error?.message ?? JSON.stringify(res.body)}`);
  if (code === 'limit_exceeded') {
    console.log('\n  that is a tier or velocity limit working, not a defect.');
    console.log('  wait for the window to pass, or run against a fresh account.\n');
  } else {
    console.log('');
  }
  process.exit(1);
};

const main = async () => {
  console.log('\nFinFusion — refund and cancel, end to end\n');

  /*
   * A payer and a payee this walk created.
   *
   * The fifth script to need this, and it was not on the original list of four
   * because it still had money when they ran out — the shared seeded wallets do
   * not empty at the same rate, so the failure arrives one walk at a time and
   * looks like a different bug each time. This one surfaced as
   * `the P2P send this walk refunds returned 422 — balance 1794, needs 3300`.
   *
   * See `scripts/lib/fresh-user.mjs`.
   */
  console.log('  setting up a payer and a payee…');
  const payer = await freshUser({ prefix: 'refund-from', minUsd: 50 });
  const payee = await freshUser({ prefix: 'refund-to', tag: uniqueTag('refundto') });

  const bilal = payer.H;
  const sana = payee.H;
  const payeeTag = payee.handle;
  const bilalUp = await stepUp(bilal);

  // --- Refund ---------------------------------------------------------------
  console.log('refund');
  const before = await usd(sana);

  const paid = await req('/payments/p2p', {
    method: 'POST',
    headers: { ...bilalUp, 'idempotency-key': key('pay') },
    body: JSON.stringify({ to: payeeTag, asset: 'USD', amount: '33.00', note: 'refund check' }),
  });
  mustSucceed('the P2P send this walk refunds', paid);
  check('a payment settles', paid.body?.status === 'settled', paid.body?.status);

  const afterPaid = await usd(sana);
  check('the recipient is up by the amount', afterPaid === before + 33, `${before} → ${afterPaid}`);

  const refunded = await req(`/payments/${paid.body.id}/refund`, {
    method: 'POST',
    headers: sana,
    body: '{}',
  });
  check(
    'the recipient can refund it',
    refunded.status === 201,
    // The message, not just the code. A checker that reports FAIL without
    // saying why sends you back to the API to ask it yourself.
    `HTTP ${refunded.status}${refunded.body?.error ? ` ${refunded.body.error.code}: ${refunded.body.error.message}` : ''}`,
  );
  check('for the same amount', refunded.body?.amount === '33.00', refunded.body?.amount);

  const afterRefund = await usd(sana);
  check('and the money actually goes back', afterRefund === before, `${afterPaid} → ${afterRefund}`);

  const twice = await req(`/payments/${paid.body.id}/refund`, {
    method: 'POST',
    headers: sana,
    body: '{}',
  });
  check('a second refund replays rather than sending again', twice.body?.id === refunded.body?.id);
  check('and the balance is unchanged', (await usd(sana)) === before);

  const bySender = await req(`/payments/${paid.body.id}/refund`, {
    method: 'POST',
    headers: bilal,
    body: '{}',
  });
  check(
    'the sender cannot refund their own payment',
    bySender.status >= 400,
    bySender.body?.error?.message,
  );

  // --- Cancel ---------------------------------------------------------------
  console.log('\ncancel');
  const balanceBefore = await usd(bilal);

  const wire = await req('/transfers/bank', {
    method: 'POST',
    headers: { ...bilalUp, 'idempotency-key': key('wire') },
    body: JSON.stringify({
      iban: validIban('HABB', '0000009876543210'),
      asset: 'USD',
      amount: '250.00',
      rail: 'wire',
      note: 'cancel check',
    }),
  });
  mustSucceed('the wire this walk cancels', wire);
  check('a wire is initiated', wire.body?.status === 'initiated', wire.body?.status);
  check('and the gross is held', (await usd(bilal)) < balanceBefore);

  const cancelled = await req(`/transfers/${wire.body.id}/cancel`, {
    method: 'POST',
    headers: bilal,
    body: '{}',
  });
  // The route resolving at all is half the point: `POST /transfers/bank` is
  // declared nearby and a bad ordering would swallow `:id/cancel`.
  check('the route resolves and cancels', cancelled.status === 200, `HTTP ${cancelled.status}`);
  check('leaving it returned', cancelled.body?.status === 'returned', cancelled.body?.status);
  check(
    'with everything back, fee included',
    (await usd(bilal)) === balanceBefore,
    `${balanceBefore} → ${await usd(bilal)}`,
  );

  const again = await req(`/transfers/${wire.body.id}/cancel`, {
    method: 'POST',
    headers: bilal,
    body: '{}',
  });
  check('cancelling twice is refused', again.status >= 400, again.body?.error?.message);

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${failures} failure(s)\n`);
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(`\n${e.stack}\n`);
  process.exit(1);
});
