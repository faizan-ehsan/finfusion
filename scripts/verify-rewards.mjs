/**
 * Live walk for M07's rewards (P7.3) through the gateway.
 *
 *   node scripts/verify-rewards.mjs
 *
 * The integration suite proves the rules against a fake ledger and hand-built
 * events. This proves the seams a fake cannot: that a bill paid in **payments**
 * really reaches the engagement service through the outbox's second
 * destination and pays real cashback and points; that a friend's first P2P
 * payment really pays a referral to both people; that missions count real
 * events; that a promo code pays; and that the campaign manager's four eyes
 * hold through the gateway.
 *
 * Fresh accounts every run (`lib/fresh-user.mjs`).
 */
import { freshUser } from './lib/fresh-user.mjs';
import { gatewayApi } from './ports.mjs';

const GW = gatewayApi();
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

async function req(path, opts = {}) {
  const res = await fetch(`${GW}${path}`, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) } });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}
const idem = (p) => ({ 'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}` });

async function stepUp(H) {
  for (let i = 0; ; i++) {
    const res = await fetch(`${GW}/auth/step-up`, { method: 'POST', headers: { 'content-type': 'application/json', ...H }, body: JSON.stringify({ password: PASSWORD }) });
    if (res.ok) return { authorization: `Bearer ${(await res.json()).accessToken}` };
    if (res.status !== 429 || i >= 5) throw new Error(`step-up ${res.status}`);
    await sleep(Number(res.headers.get('retry-after') ?? 3) * 1000 + 250);
  }
}

async function pkr(H) {
  const { body } = await req('/wallets', { headers: H });
  return Number((body?.data ?? []).find((w) => w.asset === 'PKR')?.available ?? 0);
}

/** Polls until `test` passes on the answer — the forwarder and the relay each tick every two seconds. */
async function until(fn, test, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (test(last)) return last;
    await sleep(500);
  }
  return last;
}

async function payABill(H) {
  const { body: billers } = await req('/billers', { headers: H });
  // Bills are issued in the currency the payer asks for (USD by default); BILLS10 is a PKR campaign.
  for (const b of (billers?.data ?? []).slice(0, 6)) {
    const reference = '0'.repeat(Math.max(0, (b.referenceLength ?? 8) - 4)) + String(Date.now() % 10000).padStart(4, '0');
    const fetched = await req('/bills/fetch', { method: 'POST', headers: H, body: JSON.stringify({ billerId: b.id, reference, asset: 'PKR' }) });
    if (fetched.status !== 200 || !fetched.body?.id || fetched.body.alreadyPaid || fetched.body.asset !== 'PKR') continue;
    const paid = await req(`/bills/${fetched.body.id}/pay`, { method: 'POST', headers: { ...H, ...idem('bill') }, body: JSON.stringify({}) });
    if (paid.status === 200 || paid.status === 201) return { ...fetched.body, paid: paid.body };
  }
  return null;
}

async function main() {
  console.log('M07 rewards — live walk through the gateway\n');

  console.log('1. A referral: a friend applies a code, verifies, and pays Rs 600');
  const inviterTag = `inv${Date.now().toString(36)}`;
  const inviter = await freshUser({ prefix: 'inviter', tag: inviterTag });
  const friend = await freshUser({ prefix: 'friend', tag: `frd${Date.now().toString(36)}` });
  const mine = await req('/referrals', { headers: inviter.headers });
  check('the inviter has a code and a link', /^FF[A-Z0-9]{6}$/.test(mine.body?.code ?? '') && mine.body?.link?.includes(mine.body.code), mine.body?.code);
  const applied = await req('/referrals/apply', { method: 'POST', headers: friend.headers, body: JSON.stringify({ code: mine.body.code }) });
  check('the friend applies it', applied.status === 201, `HTTP ${applied.status} ${applied.body?.error?.message ?? ''}`);
  const own = await req('/referrals/apply', { method: 'POST', headers: inviter.headers, body: JSON.stringify({ code: mine.body.code }) });
  check('their own code is refused', own.body?.error?.details?.[0]?.issue === 'own_code', own.body?.error?.message);
  const inviterBefore = await pkr(inviter.headers);
  const FH = await stepUp(friend.headers);
  const sent = await req('/payments/p2p', { method: 'POST', headers: { ...FH, ...idem('p2p') }, body: JSON.stringify({ to: `@${inviterTag}`, asset: 'PKR', amount: '600.00' }) });
  check('the friend sends Rs 600', sent.body?.status === 'settled', `HTTP ${sent.status} ${sent.body?.error?.message ?? ''}`);
  const rewarded = await until(() => req('/referrals', { headers: inviter.headers }), (r) => r.body?.rewardedCount === 1 && r.body?.earned === '200.00');
  check('the referral pays out', rewarded.body?.rewardedCount === 1 && rewarded.body?.earned === '200.00', `earned ${rewarded.body?.earned}`);
  const inviterAfter = await pkr(inviter.headers);
  check('the inviter’s wallet: +600 from the friend, +200 for the referral', Math.abs(inviterAfter - inviterBefore - 800) < 0.001, `${inviterBefore} → ${inviterAfter}`);
  const welcome = await until(() => req('/notifications', { headers: friend.headers }), (r) => (r.body?.data ?? []).some((n) => /welcome bonus/i.test(n.title ?? '')));
  check('the friend is told about their Rs 100', (welcome.body?.data ?? []).some((n) => /100\.00 welcome bonus/i.test(n.title ?? '')));

  console.log('\n2. A bill paid in payments earns cashback and points here');
  // A first payment to a biller asks for a step-up, like any new recipient.
  const billed = await payABill(await stepUp(friend.headers));
  check('a PKR bill is paid', Boolean(billed), billed ? `${billed.amount ?? billed.total} PKR` : 'no payable bill found');
  if (billed) {
    const hub = await until(() => req('/rewards', { headers: friend.headers }), (r) => Number(r.body?.earned?.cashback ?? 0) > 0);
    const amount = Number(billed.amount);
    const expected = Math.min(Math.round(amount * 10) / 100, 200);
    // BILLS10's own grant, not the hub's total: another cashback campaign live
    // on the same stack (one a reviewer made, or another walk's) pays on the
    // same bill too, and that is correct.
    const grants = await until(
      () => req('/rewards/grants?kind=cashback&limit=20', { headers: friend.headers }),
      (r) => (r.body?.data ?? []).some((g) => g.campaign?.code === 'BILLS10' && g.status === 'posted'),
    );
    const bills10 = (grants.body?.data ?? []).find((g) => g.campaign?.code === 'BILLS10' && g.status === 'posted');
    check('BILLS10 paid 10%, at most Rs 200', Math.abs(Number(bills10?.amount) - expected) < 0.011, `BILLS10 ${bills10?.amount}, expected ${expected.toFixed(2)} (all cashback ${hub.body?.earned?.cashback})`);
    check('points: one per Rs 100', hub.body?.points?.balance === Math.floor(amount / 100), `${hub.body?.points?.balance} points for Rs ${amount}`);
    const told = await until(() => req('/notifications', { headers: friend.headers }), (r) => (r.body?.data ?? []).some((n) => /cashback/i.test(n.title ?? '')));
    check('the customer is told about the cashback', (told.body?.data ?? []).some((n) => /cashback/i.test(n.title ?? '')));
  }

  console.log('\n3. Missions count the real events');
  const ms = await until(() => req('/missions', { headers: friend.headers }), (r) => (r.body?.data ?? []).find((m) => m.code === 'SEND_A_FRIEND')?.claimable);
  const sendFriend = (ms.body?.data ?? []).find((m) => m.code === 'SEND_A_FRIEND');
  check('"Send money to a friend" is done and claimable', sendFriend?.claimable === true, JSON.stringify(sendFriend ?? {}));
  const claim = await req('/missions/SEND_A_FRIEND/claim', { method: 'POST', headers: { ...friend.headers, ...idem('claim') } });
  check('claimed for 50 points', claim.body?.points?.points === 50, `HTTP ${claim.status}`);
  const again = await req('/missions/SEND_A_FRIEND/claim', { method: 'POST', headers: { ...friend.headers, ...idem('claim2') } });
  check('only once', again.body?.error?.details?.[0]?.issue === 'already_claimed', again.body?.error?.message);
  const small = await req('/rewards/redeem', { method: 'POST', headers: { ...friend.headers, ...idem('redeem') }, body: JSON.stringify({ points: 100 }) });
  check('redeeming under 500 points is refused', small.body?.error?.details?.[0]?.issue === 'below_minimum', small.body?.error?.message);

  console.log('\n4. A promo code');
  const before = await pkr(friend.headers);
  const promo = await req('/promo/redeem', { method: 'POST', headers: { ...friend.headers, ...idem('promo') }, body: JSON.stringify({ code: 'welcome100' }) });
  check('WELCOME100 pays Rs 100', promo.body?.amount === '100.00' && promo.body?.status === 'posted', `HTTP ${promo.status} ${promo.body?.error?.message ?? ''}`);
  check('the wallet +100.00', Math.abs((await pkr(friend.headers)) - before - 100) < 0.001);
  const twice = await req('/promo/redeem', { method: 'POST', headers: { ...friend.headers, ...idem('promo2') }, body: JSON.stringify({ code: 'WELCOME100' }) });
  check('once per person', twice.body?.error?.details?.[0]?.issue === 'already_redeemed', twice.body?.error?.message);

  console.log('\n5. The campaign manager: four eyes, through the gateway');
  const author = await freshUser({ prefix: 'author' });
  const approver = await freshUser({ prefix: 'approver' });
  const code = `WALK${Date.now().toString(36).toUpperCase().slice(-6)}`;
  const draft = await req('/admin/campaigns', {
    method: 'POST',
    headers: author.headers,
    body: JSON.stringify({ kind: 'cashback', code, name: 'Walk test', trigger: 'topup', percent: 5, maxPerGrant: '20', budget: '100' }),
  });
  check('a draft is written', draft.body?.status === 'draft', `HTTP ${draft.status} ${draft.body?.error?.message ?? ''}`);
  await req(`/admin/campaigns/${draft.body?.id}/submit`, { method: 'POST', headers: author.headers });
  const selfApprove = await req(`/admin/campaigns/${draft.body?.id}/approve`, { method: 'POST', headers: author.headers });
  check('its author cannot approve it', selfApprove.body?.error?.details?.[0]?.issue === 'own_campaign', selfApprove.body?.error?.message);
  const approved = await req(`/admin/campaigns/${draft.body?.id}/approve`, { method: 'POST', headers: approver.headers });
  check('someone else can', approved.body?.status === 'active', `HTTP ${approved.status}`);
  const ended = await req(`/admin/campaigns/${draft.body?.id}/end`, { method: 'POST', headers: approver.headers });
  check('and it can be ended', ended.body?.status === 'ended');
  const ops = await req('/admin/rewards', { headers: approver.headers });
  check('the points liability reconciles with the ledger', ops.body?.points?.matches === true, JSON.stringify(ops.body?.points ?? {}));

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll rewards checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
