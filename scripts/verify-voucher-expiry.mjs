/**
 * Live check for voucher expiry (P4.5 gap-closure).
 *
 *   node scripts/verify-voucher-expiry.mjs
 *
 * Split from `verify-topups.mjs` because it needs a step the API deliberately
 * cannot do: ageing a voucher past its expiry date. There is no endpoint for
 * that and there should not be — one that could age a voucher on demand could
 * destroy every outstanding voucher in the platform. So this script buys a
 * voucher through the gateway, then asks *you* to backdate it in the database
 * and re-run with the id, which keeps the dangerous capability outside the
 * service.
 *
 *   node scripts/verify-voucher-expiry.mjs            # buys, prints the id
 *   node scripts/verify-voucher-expiry.mjs <voucherId> # verifies the sweep
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PAY = process.env.PAYMENTS_URL ?? 'http://localhost:3007/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
/**
 * Which seeded account to buy as.
 *
 * Configurable because the velocity limit is twenty movements an hour and this
 * walk is meant to be re-runnable. Hitting that limit is the limit working, not
 * a failure — but it does mean a second run in the same hour needs a different
 * account, so making that a flag beats making somebody wait.
 */
const WHO = process.env.VOUCHER_TEST_USER ?? 'bilal';

const req = async (base, path, opts = {}) => {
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
  return { status: res.status, body };
};

/** Step-up, retried past the throttle — it is per-account and easily tripped. */
const authed = async (tag) => {
  const { body } = await req(GW, '/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: `${tag}@finfusion.local`, password: PASSWORD }),
  });
  if (!body?.accessToken) throw new Error(`login ${tag} failed`);
  let H = { authorization: `Bearer ${body.accessToken}` };

  for (let i = 0; i < 6; i++) {
    const r = await req(GW, '/auth/step-up', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (r.status < 400) return { authorization: `Bearer ${r.body.accessToken}` };
    if (r.status !== 429) throw new Error(`step-up ${r.status}`);
    await new Promise((s) => setTimeout(s, 3000));
  }
  throw new Error('step-up throttled');
};

const buy = async () => {
  const H = await authed(WHO);
  const r = await req(GW, '/vouchers', {
    method: 'POST',
    headers: { ...H, 'idempotency-key': `exp-${Date.now()}` },
    body: JSON.stringify({ amount: '10.00', note: 'expiry proof' }),
  });
  if (r.status !== 201) {
    // The velocity limit is per hour and this walk is easy to re-run. Say so
    // plainly: six confusing failures reading "undefined" teach you to distrust
    // the script, which is worse than no script.
    console.log(`\n  could not buy: ${r.status} ${r.body?.error?.message ?? ''}`);
    if (r.body?.error?.code === 'limit_exceeded') {
      console.log('  this is the velocity limit doing its job — wait an hour or use another account\n');
    }
    process.exit(1);
  }
  console.log(`\n  bought voucher ${r.body.id} (${r.body.amount} ${r.body.asset})`);
  console.log('\n  now age it and re-run:');
  console.log(
    `    docker exec finfusion-postgres-1 psql -U finfusion -d finfusion -c ` +
      `"UPDATE payments.vouchers SET expires_at = now() - interval '1 day' WHERE id='${r.body.id}';"`,
  );
  console.log(`    node scripts/verify-voucher-expiry.mjs ${r.body.id}\n`);
};

const verify = async (id) => {
  let failures = 0;
  const check = (label, ok, detail = '') => {
    if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
    else {
      failures++;
      console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
    }
  };

  console.log('\nvoucher expiry (live)\n');
  const before = await req(GW, '/vouchers', { headers: await authed(WHO) });
  const mineBefore = (before.body?.data ?? []).find((v) => v.id === id);
  check('voucher is outstanding before the sweep', mineBefore?.status === 'issued', mineBefore?.status);

  const swept = await req(PAY, '/internal/vouchers/expire', {
    method: 'POST',
    headers: { 'x-internal-key': KEY },
  });
  check('sweep ran', swept.status === 200, JSON.stringify(swept.body));
  check('it expired at least this one', (swept.body?.expired ?? 0) >= 1);

  const after = await req(GW, '/vouchers', { headers: await authed(WHO) });
  const mineAfter = (after.body?.data ?? []).find((v) => v.id === id);
  check('voucher now reads expired', mineAfter?.status === 'expired', mineAfter?.status);

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
  process.exit(failures === 0 ? 0 : 1);
};

const id = process.argv[2];
(id ? verify(id) : buy()).catch((e) => {
  console.error(`\ncrashed: ${e.message}\n`);
  process.exit(1);
});
