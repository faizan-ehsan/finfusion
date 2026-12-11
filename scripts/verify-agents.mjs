/**
 * Live walk for M07's agent network — P7.1 and P7.2 — through the gateway.
 *
 *   node scripts/verify-agents.mjs
 *
 * The integration suites prove the engagement service against fakes. This
 * proves what a fake cannot: that a fresh account can apply with real papers,
 * be approved by someone else, fund a float from its own wallet, and then serve
 * a customer at the counter — the customer's code arriving in their real inbox,
 * the cash-in landing in their real wallet and feed, a cash-out going through
 * their real tier limits — and that the settlement report's reconciliation
 * agrees with the real ledger before and after a settlement.
 *
 * Every account is fresh (`lib/fresh-user.mjs`), so the walk never depends on
 * what an earlier one spent.
 */
import { freshUser } from './lib/fresh-user.mjs';
import { engagementRoot, gatewayApi } from './ports.mjs';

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
  const isForm = opts.body instanceof FormData;
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, headers: res.headers };
}

const idem = (p) => ({ 'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}` });

async function stepUp(H) {
  for (let i = 0; ; i++) {
    const res = await fetch(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...H },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (res.ok) return { authorization: `Bearer ${(await res.json()).accessToken}` };
    if (res.status !== 429 || i >= 5) throw new Error(`step-up ${res.status}`);
    await sleep(Number(res.headers.get('retry-after') ?? 3) * 1000 + 250);
  }
}

async function pkr(H) {
  const { body } = await req('/wallets', { headers: H });
  return Number((body?.data ?? []).find((w) => w.asset === 'PKR')?.available ?? 0);
}

/** The customer's newest notification with this template, waiting for the relay if need be. */
async function inboxItem(H, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { body } = await req('/notifications', { headers: H });
    const hit = (body?.data ?? []).find(predicate);
    if (hit) return hit;
    await sleep(500);
  }
  return null;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(1)]);

async function becomeAgent(prefix) {
  const owner = await freshUser({ prefix });
  const H = owner.headers;
  const app = await req('/agents/onboard', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ businessName: 'Raza General Store', shopAddress: 'Shop 12, Main Bazaar, Model Town', city: 'Lahore', phone: '0300 1234567' }),
  });
  if (app.status >= 300) throw new Error(`onboard ${app.status} ${JSON.stringify(app.body)}`);
  for (const kind of ['cnic_front', 'cnic_back', 'shop_photo']) {
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', new Blob([PNG], { type: 'image/png' }), `${kind}.png`);
    const r = await req('/agents/onboard/documents', { method: 'POST', headers: H, body: form });
    if (r.status >= 300) throw new Error(`document ${kind} ${r.status} ${JSON.stringify(r.body)}`);
  }
  const sub = await req('/agents/onboard/submit', { method: 'POST', headers: H, body: JSON.stringify({ agreementAccepted: true }) });
  if (sub.status >= 300) throw new Error(`submit ${sub.status} ${JSON.stringify(sub.body)}`);
  return { ...owner, agentId: sub.body.id, agentCode: sub.body.agentCode };
}

async function main() {
  console.log('M07 agents — live walk through the gateway\n');

  console.log('1. An agent applies, and someone else approves them');
  const agent = await becomeAgent('agentwalk');
  check('application submitted', Boolean(agent.agentId), agent.agentCode);
  const reviewer = await freshUser({ prefix: 'reviewer' });
  const decided = await req(`/admin/agents/${agent.agentId}/decide`, {
    method: 'POST',
    headers: reviewer.headers,
    body: JSON.stringify({ decision: 'approve', kind: 'agent' }),
  });
  check('approved by a reviewer', decided.body?.status === 'approved', `HTTP ${decided.status}`);

  console.log('\n2. The float, from the owner’s own wallet (S33)');
  const AH = await stepUp(agent.headers);
  const top = await req('/agents/float/topup', { method: 'POST', headers: { ...AH, ...idem('topup') }, body: JSON.stringify({ amount: '20000' }) });
  check('top-up posted', top.body?.status === 'posted', `HTTP ${top.status}`);
  const me = await req('/agents/me', { headers: agent.headers });
  check('float shows Rs 20,000', me.body?.agent?.balances?.float === '20000.00', me.body?.agent?.balances?.float);

  console.log('\n3. A customer, looked up by @tag');
  const tag = `cust${Date.now().toString(36)}`;
  const cust = await freshUser({ prefix: 'cashcust', tag });
  const look = await req(`/agents/customers/lookup?customer=${encodeURIComponent(`@${tag}`)}`, { headers: agent.headers });
  check('lookup answers eligible, with a masked name', look.body?.eligible === true, JSON.stringify(look.body));
  const custBefore = await pkr(cust.headers);

  console.log('\n4. Cash-in Rs 5,000 (S31): the code reaches the customer, the agent enters it');
  const started = await req('/agents/cashin', { method: 'POST', headers: { ...agent.headers, ...idem('cashin') }, body: JSON.stringify({ customer: `@${tag}`, amount: '5000' }) });
  check('waiting for the code', started.body?.status === 'awaiting_otp' && started.body?.codeSent === true, `HTTP ${started.status} ${started.body?.status}`);
  const note = await inboxItem(cust.headers, (n) => /cash-in/i.test(n.title ?? '') && /\b\d{6}\b/.test(n.title ?? ''));
  const code = note?.title?.match(/\b(\d{6})\b/)?.[1];
  check('the customer’s inbox has the code', Boolean(code), note?.title ?? 'nothing arrived');
  const wrong = await req(`/agents/cash/${started.body.id}/confirm`, {
    method: 'POST',
    headers: { ...agent.headers, ...idem('wrong') },
    body: JSON.stringify({ code: code === '000000' ? '111111' : '000000' }),
  });
  check('a wrong code is refused and costs a try', wrong.body?.error?.details?.[0]?.issue === 'wrong_code', wrong.body?.error?.message);
  const t0 = performance.now();
  const confirmed = await req(`/agents/cash/${started.body.id}/confirm`, { method: 'POST', headers: { ...agent.headers, ...idem('confirm') }, body: JSON.stringify({ code }) });
  const ms = Math.round(performance.now() - t0);
  check('the right code posts it', confirmed.body?.status === 'posted', `HTTP ${confirmed.status}, ${ms} ms round trip through the gateway`);
  const custAfterIn = await pkr(cust.headers);
  check('the customer’s wallet +5,000.00', Math.abs(custAfterIn - custBefore - 5000) < 0.001, `${custBefore} → ${custAfterIn}`);
  const received = await inboxItem(cust.headers, (n) => /added at/i.test(n.title ?? ''));
  check('the customer is told it arrived', Boolean(received), received?.title ?? 'no notification');
  const feed = await req('/activity?limit=10', { headers: cust.headers });
  const line = (feed.body?.data ?? []).find((i) => i.id === started.body.id);
  check('it is in the customer’s feed as agent cash', line?.kind === 'agent_cash' && line?.direction === 'in', line ? `${line.kind} ${line.direction} ${line.amount}` : 'missing');

  console.log('\n5. Cash-out Rs 2,000 (S32): through the customer’s limits, fee Rs 30');
  const out = await req('/agents/cashout', { method: 'POST', headers: { ...agent.headers, ...idem('cashout') }, body: JSON.stringify({ customer: `@${tag}`, amount: '2000' }) });
  check('waiting, with the fee shown', out.body?.status === 'awaiting_otp' && out.body?.fee === '30.00' && out.body?.total === '2030.00', `${out.body?.fee} / ${out.body?.total}`);
  const outNote = await inboxItem(cust.headers, (n) => /cash-out/i.test(n.title ?? '') && /\b\d{6}\b/.test(n.title ?? ''));
  const outCode = outNote?.title?.match(/\b(\d{6})\b/)?.[1];
  const outDone = await req(`/agents/cash/${out.body.id}/confirm`, { method: 'POST', headers: { ...agent.headers, ...idem('confirm-out') }, body: JSON.stringify({ code: outCode }) });
  check('posted', outDone.body?.status === 'posted', `HTTP ${outDone.status} ${outDone.body?.error?.message ?? ''}`);
  const custAfterOut = await pkr(cust.headers);
  check('the customer’s wallet −2,030.00', Math.abs(custAfterIn - custAfterOut - 2030) < 0.001, `${custAfterIn} → ${custAfterOut}`);

  console.log('\n6. What the agent reads');
  const dash = await req('/agents/dashboard', { headers: agent.headers });
  check('dashboard: float 17,000.00 and today’s counts', dash.body?.float === '17000.00' && dash.body?.today?.cashIn?.count === 1 && dash.body?.today?.cashOut?.count === 1, `float ${dash.body?.float}`);
  check('commission 25.00 + 18.00', dash.body?.commission === '43.00', dash.body?.commission);
  const comm = await req('/agents/commissions', { headers: agent.headers });
  check('commissions list two, own', comm.body?.data?.length === 2 && comm.body.data.every((c) => c.source === 'own'), comm.body?.summary?.allTime);
  const customers = await req('/agents/customers', { headers: agent.headers });
  check('the customer is listed, masked', customers.body?.data?.[0]?.customerUserId === cust.userId, customers.body?.data?.[0]?.customerLabel);
  const csv = await fetch(`${GW}/agents/transactions/export`, { headers: agent.headers });
  check('CSV export', csv.headers.get('content-type')?.startsWith('text/csv') && (await csv.text()).startsWith('id,created_at'), csv.headers.get('content-type') ?? '');

  console.log('\n7. Settlement (S35) and the reconciliation');
  const before = await req('/agents/settlement', { headers: agent.headers });
  check('reconciles against the ledger', before.body?.reconciliation?.matches === true, JSON.stringify(before.body?.reconciliation));
  const walletBefore = await pkr(agent.headers);
  const AH2 = await stepUp(agent.headers);
  const settled = await req('/agents/settlement', { method: 'POST', headers: { ...AH2, ...idem('settle') }, body: JSON.stringify({ float: '1000' }) });
  check('settled: commission 43.00 + float 1,000.00', settled.body?.status === 'posted' && settled.body?.amount === '1043.00', `HTTP ${settled.status} ${settled.body?.amount ?? settled.body?.error?.message}`);
  const walletAfter = await pkr(agent.headers);
  check('the owner’s wallet +1,043.00', Math.abs(walletAfter - walletBefore - 1043) < 0.001, `${walletBefore} → ${walletAfter}`);
  const after = await req('/agents/settlement', { headers: agent.headers });
  check('still reconciles after', after.body?.reconciliation?.matches === true && after.body?.reconciliation?.commission?.ledger === '0.00', JSON.stringify(after.body?.reconciliation?.float));
  const adminView = await req(`/admin/agents/${agent.agentId}/settlement`, { headers: reviewer.headers });
  check('the reviewer sees the same reconciliation', adminView.body?.reconciliation?.matches === true, `HTTP ${adminView.status}`);

  console.log('\n8. The confirm-latency signal (M07 §9: < 300 ms)');
  const metrics = await fetch(`${engagementRoot()}/metrics`).then((r) => r.text());
  const count = metrics.match(/finfusion_engagement_cash_confirm_seconds_count\{kind="cash_in"\}\s+(\d+)/)?.[1];
  check('finfusion_engagement_cash_confirm_seconds is recorded', Number(count ?? 0) >= 1, `cash_in count ${count}`);

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll agent checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
