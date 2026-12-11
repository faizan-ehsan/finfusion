#!/usr/bin/env node
/**
 * Phase 7 acceptance walk — the first line of P07's Definition of Done.
 *
 *   node scripts/verify-phase7-acceptance.mjs
 *
 * It writes its transcript to `docs/demos/phase-7-acceptance.md`.
 *
 * ## The criterion, walked in the order it is written
 *
 * P07 §Acceptance Criteria:
 *
 * > *Agent cash-in credits customer + posts commission; a cashback campaign
 * > pays out; monthly statement PDF is correct; nano-loan disburses and repays
 * > (and handles a default).*
 *
 * `verify-agents.mjs`, `verify-rewards.mjs` and `verify-loans-statements.mjs`
 * walk every feature of M07. This follows the sentence: one counter serving
 * one customer, a campaign written, approved by someone else and paid, that
 * customer's statement checked against their wallet, and one borrower through
 * a loan repaid and a loan defaulted — the money checked at each step against
 * the published rules (ADR-019: cash-in commission 0.5%; cashback 10% capped;
 * loans 5% flat in two halves, Rs 100 late fee, default 30 days after the due
 * date) and the ledger's own invariant at the start and the end.
 *
 * ## The clock
 *
 * A loan "day" is the sandbox day (`ENGAGEMENT_SANDBOX_DAY_SECONDS`, ADR-018
 * §5). At the default 60 seconds a default takes an hour; the walk refuses to
 * wait that long and asks for a shorter day instead:
 *
 *   ENGAGEMENT_SANDBOX_DAY_SECONDS=5 powershell -File scripts\restart-all.ps1
 *
 * At 5 seconds an installment falls due 75 s after the loan and a default
 * comes 300 s after it, so the walk takes about eight minutes.
 *
 * Every account is new (`freshUser`): a walk that leans on a seeded wallet
 * passes or fails depending on what ran before it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { freshUser, stepUp } from './lib/fresh-user.mjs';
import { engagementRoot, gatewayApi, moneyApi } from './ports.mjs';

const GW = gatewayApi();
const MONEY = moneyApi();
const ENGAGEMENT = engagementRoot();
const REPORT = fileURLToPath(new URL('../docs/demos/phase-7-acceptance.md', import.meta.url));
mkdirSync(fileURLToPath(new URL('../docs/demos/', import.meta.url)), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(1)]);

let pass = 0;
let fail = 0;
/** Whether the default leg ran — only a full walk replaces the committed transcript. */
let fullWalk = false;
const lines = [];
const say = (s) => {
  console.log(s);
  lines.push(s);
};
const check = (label, ok, detail = '') => {
  if (ok) pass++;
  else fail++;
  say(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  return ok;
};
const heading = (s) => say(`\n${s}`);

async function api(user, method, path, body, extra = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), ...(user?.H ?? {}), ...extra },
    ...(body === undefined ? {} : { body: isForm ? body : JSON.stringify(body) }),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch {
    json = null;
  }
  return { status: res.status, body: json, buf, type: res.headers.get('content-type') ?? '' };
}
const idem = (p) => ({ 'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}` });

async function waitFor(fn, ms = 30_000, every = 1_000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(every);
  }
}

/** "12.34" → 1234n, exactly. */
const paisa = (v) => {
  const s = String(v ?? '0');
  const neg = s.startsWith('-');
  const [w, f = ''] = s.replace('-', '').split('.');
  const n = BigInt(w || '0') * 100n + BigInt((f + '00').slice(0, 2));
  return neg ? -n : n;
};
const rs = (c) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;

async function pkr(user) {
  const { body } = await api(user, 'GET', '/wallets');
  return paisa((body?.data ?? []).find((w) => w.asset === 'PKR')?.available ?? '0');
}

async function inbox(user, pattern, ms = 30_000) {
  return waitFor(async () => {
    const { body } = await api(user, 'GET', '/notifications');
    return (body?.data ?? []).find((n) => pattern.test(`${n.title ?? ''} ${n.body ?? ''}`)) ?? null;
  }, ms, 500);
}

async function ledgerInvariant() {
  const res = await fetch(`${MONEY}/health/ledger`).catch(() => null);
  if (!res?.ok) return { ok: false, why: `health/ledger ${res?.status ?? 'unreachable'}` };
  const body = await res.json();
  const inv = body?.invariant;
  return { ok: inv?.ok === true && (inv?.drift?.length ?? 0) === 0, why: `debits = credits per asset; ${body?.counts?.entries ?? '?'} entries, drift ${inv?.drift?.length ?? '?'}` };
}

async function metric(name) {
  const res = await fetch(`${ENGAGEMENT}/metrics`).catch(() => null);
  if (!res?.ok) return null;
  return (await res.text())
    .split('\n')
    .filter((l) => l.startsWith(name) && !l.startsWith('#'))
    .map((l) => ({ line: l, value: Number(l.trim().split(/\s+/).pop()) }));
}

async function payABill(user) {
  const H = { H: await stepUp(user) };
  const { body: billers } = await api(user, 'GET', '/billers');
  for (const b of (billers?.data ?? []).filter((x) => x.category === 'electricity').concat(billers?.data ?? []).slice(0, 8)) {
    const reference = '0'.repeat(Math.max(0, (b.referenceLength ?? 8) - 4)) + String(Date.now() % 10000).padStart(4, '0');
    const fetched = await api(user, 'POST', '/bills/fetch', { billerId: b.id, reference, asset: 'PKR' });
    if (fetched.status !== 200 || !fetched.body?.id || fetched.body.alreadyPaid || fetched.body.asset !== 'PKR') continue;
    const paid = await api(H, 'POST', `/bills/${fetched.body.id}/pay`, {}, idem('bill'));
    if (paid.status === 200 || paid.status === 201) return { biller: b, bill: fetched.body };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------

say('FinFusion — Phase 7 acceptance walk');
say(`  ${new Date().toISOString()}  ·  gateway ${GW}`);

try {
  heading('0. Before');
  const inv0 = await ledgerInvariant();
  check('the ledger balances before the walk', inv0.ok, inv0.why);

  // --- 1. Agent cash-in -------------------------------------------------------------------------
  heading('1. Agent cash-in credits the customer and posts the commission (S31)');
  const owner = await freshUser({ prefix: 'acc7agent' });
  await api(owner, 'POST', '/agents/onboard', { businessName: 'Acceptance Mobile Shop', shopAddress: 'Shop 7, Liberty Market', city: 'Lahore', phone: '0300 7777777' });
  for (const kind of ['cnic_front', 'cnic_back', 'shop_photo']) {
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', new Blob([PNG], { type: 'image/png' }), `${kind}.png`);
    await api(owner, 'POST', '/agents/onboard/documents', form);
  }
  const submitted = await api(owner, 'POST', '/agents/onboard/submit', { agreementAccepted: true });
  check('a shopkeeper applies with three papers and the agreement', submitted.body?.status === 'pending', `HTTP ${submitted.status} ${submitted.body?.agentCode ?? ''}`);
  const reviewer = await freshUser({ prefix: 'acc7review' });
  const self = await api(owner, 'POST', `/admin/agents/${submitted.body?.id}/decide`, { decision: 'approve', kind: 'agent' });
  check('they cannot approve themselves', self.status >= 400, `HTTP ${self.status}`);
  const decided = await api(reviewer, 'POST', `/admin/agents/${submitted.body?.id}/decide`, { decision: 'approve', kind: 'agent' });
  check('someone else approves them', decided.body?.status === 'approved', `HTTP ${decided.status}`);
  const top = await api({ H: await stepUp(owner) }, 'POST', '/agents/float/topup', { amount: '20000' }, idem('topup'));
  check('Rs 20,000 float from the owner’s own wallet (S33), behind a step-up', top.body?.status === 'posted', `HTTP ${top.status}`);

  const tag = `acc7c${Date.now().toString(36)}`;
  const customer = await freshUser({ prefix: 'acc7cust', tag });
  const walletBefore = await pkr(customer);
  const meBefore = (await api(owner, 'GET', '/agents/me')).body?.agent?.balances;
  const started = await api(owner, 'POST', '/agents/cashin', { customer: `@${tag}`, amount: '5000' }, idem('cashin'));
  check('the agent starts a Rs 5,000 cash-in; the customer is sent a code', started.body?.status === 'awaiting_otp' && started.body?.codeSent === true, `HTTP ${started.status}`);
  const codeNote = await inbox(customer, /\b\d{6}\b/);
  const code = /\b(\d{6})\b/.exec(`${codeNote?.title ?? ''} ${codeNote?.body ?? ''}`)?.[1];
  check('the code reaches the customer’s phone', Boolean(code));
  const t0 = performance.now();
  const confirmed = await api(owner, 'POST', `/agents/cash/${started.body?.id}/confirm`, { code }, idem('confirm'));
  const ms = Math.round(performance.now() - t0);
  check('the agent types it; the money moves', confirmed.body?.status === 'posted', `${ms} ms through the gateway`);
  const walletAfter = await pkr(customer);
  check('the customer’s wallet: + Rs 5,000.00 exactly', walletAfter - walletBefore === 500_000n, `${rs(walletBefore)} → ${rs(walletAfter)}`);
  const meAfter = (await api(owner, 'GET', '/agents/me')).body?.agent?.balances;
  check('the float: − Rs 5,000.00', paisa(meBefore?.float) - paisa(meAfter?.float) === 500_000n, `${meBefore?.float} → ${meAfter?.float}`);
  check('the commission: + Rs 25.00 (0.5%, paid by FinFusion)', paisa(meAfter?.commission) - paisa(meBefore?.commission) === 2_500n, `${meBefore?.commission} → ${meAfter?.commission}`);
  const told = await inbox(customer, /added at/i);
  check('the customer is told the cash arrived', Boolean(told), told?.title);
  const settle = await api(owner, 'GET', '/agents/settlement');
  check('the counter’s float and commission reconcile with the ledger', settle.body?.reconciliation?.matches === true, JSON.stringify(settle.body?.reconciliation ?? {}));

  // --- 2. Cashback --------------------------------------------------------------------------
  heading('2. A cashback campaign, written, approved by someone else, pays out (S36)');
  const author = await freshUser({ prefix: 'acc7author' });
  const ccode = `ACC${Date.now().toString(36).toUpperCase()}`.slice(0, 20);
  const draft = await api(author, 'POST', '/admin/campaigns', {
    kind: 'cashback',
    code: ccode,
    name: 'Acceptance: 10% back on bills',
    trigger: 'bill_paid',
    percent: 10,
    maxPerGrant: '200',
    budget: '5000',
  });
  check('a campaign is drafted: 10% back on bills, at most Rs 200, budget Rs 5,000', draft.body?.status === 'draft', `HTTP ${draft.status} ${draft.body?.error?.message ?? ''}`);
  await api(author, 'POST', `/admin/campaigns/${draft.body?.id}/submit`);
  const own = await api(author, 'POST', `/admin/campaigns/${draft.body?.id}/approve`);
  check('its author cannot approve it', own.status >= 400, `HTTP ${own.status}`);
  const approved = await api(reviewer, 'POST', `/admin/campaigns/${draft.body?.id}/approve`);
  check('another reviewer approves it; it is live', approved.body?.status === 'active', `HTTP ${approved.status}`);
  const beforeBill = await pkr(customer);
  const billed = await payABill(customer);
  check('the customer pays a PKR bill', Boolean(billed), billed ? `${billed.biller.name}: Rs ${billed.bill.amount}` : 'no payable bill');
  if (billed) {
    const expected = (() => {
      const ten = (paisa(billed.bill.amount) * 10n + 50n) / 100n;
      return ten > 20_000n ? 20_000n : ten;
    })();
    const grant = await waitFor(async () => {
      const g = await api(customer, 'GET', '/rewards/grants?limit=20');
      return (g.body?.data ?? []).find((x) => x.campaign?.code === ccode && x.status === 'posted') ?? null;
    }, 45_000);
    check('the campaign pays 10% of the bill, capped at Rs 200', grant && paisa(grant.amount) === expected, grant ? `Rs ${grant.amount} on a Rs ${billed.bill.amount} bill` : 'no grant');
    const detail = await api(reviewer, 'GET', `/admin/campaigns/${draft.body?.id}`);
    check('the campaign’s spend equals the ledger’s', detail.body && paisa(detail.body.campaign?.spent) === expected && detail.body.stats?.ledgerSpent === detail.body.campaign?.spent, `spent ${detail.body?.campaign?.spent}, ledger ${detail.body?.stats?.ledgerSpent}`);
    const allGrants = await api(customer, 'GET', '/rewards/grants?limit=20');
    const fromBill = (allGrants.body?.data ?? []).filter((x) => x.kind === 'cashback' && x.status === 'posted').reduce((t, x) => t + paisa(x.amount), 0n);
    const afterBill = await waitFor(async () => {
      const w = await pkr(customer);
      return w === beforeBill - paisa(billed.bill.amount) + fromBill ? w : null;
    }, 20_000);
    check('the wallet: − the bill + every cashback it earned', afterBill !== null, `${rs(beforeBill)} − ${billed.bill.amount} + ${rs(fromBill)}`);
    const note = await inbox(customer, /cashback/i);
    check('the customer is told', Boolean(note), note?.title);
  }
  // Ended, so it does not go on paying on every later walk's bills.
  await api(reviewer, 'POST', `/admin/campaigns/${draft.body?.id}/end`);

  // --- 3. Statement ---------------------------------------------------------------------------
  heading('3. The monthly statement is correct');
  const now = new Date(Date.now() + 5 * 3600_000);
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const st = await api(customer, 'POST', '/statements/generate', { asset: 'PKR', month });
  check('this month’s PKR statement is made from the ledger', st.status === 201, `${st.body?.lines} lines`);
  const wallet = await pkr(customer);
  check(
    'opening + money in − money out = closing',
    paisa(st.body?.opening) + paisa(st.body?.moneyIn) - paisa(st.body?.moneyOut) === paisa(st.body?.closing),
    `${st.body?.opening} + ${st.body?.moneyIn} − ${st.body?.moneyOut} = ${st.body?.closing}`,
  );
  check('the closing balance is the wallet’s', paisa(st.body?.closing) === wallet, `${st.body?.closing} vs ${rs(wallet)}`);
  check('every movement is a line: the cash-in, the bill and its cashback included', (st.body?.lines ?? 0) >= 3, `${st.body?.lines} lines`);
  const pdf = await api(customer, 'GET', `/statements/${st.body?.id}/download`);
  check('the PDF downloads, and only for its owner', pdf.status === 200 && pdf.buf.subarray(0, 5).toString('latin1') === '%PDF-' && (await api(owner, 'GET', `/statements/${st.body?.id}/download`)).status === 404, `${pdf.buf.length} bytes`);

  // --- 4. Nano-loan -----------------------------------------------------------------------------
  heading('4. A nano-loan disburses and is repaid (S39, S40)');
  const elig0 = await api(customer, 'GET', '/loans/eligibility');
  const day = elig0.body?.offer?.dayLengthSeconds ?? 60;
  const shortDay = day <= 10;
  fullWalk = shortDay;
  say(`  ·    a sandbox day is ${day} s${shortDay ? '' : ' — the default leg needs a short day and is skipped (ENGAGEMENT_SANDBOX_DAY_SECONDS=5)'}`);

  const btag = `acc7b${Date.now().toString(36)}`;
  const borrower = await freshUser({ prefix: 'acc7borrow', tag: btag });
  const friend = await freshUser({ prefix: 'acc7friend' });
  const FH = { H: await stepUp(friend) };
  for (let i = 0; i < 20; i++) await api(FH, 'POST', '/payments/p2p', { to: `@${btag}`, asset: 'PKR', amount: '50.00' }, idem(`p2p${i}`));
  const quote = await api(borrower, 'POST', '/fx/quote', { fromAsset: 'USD', toAsset: 'PKR', amount: '2000' });
  await api(borrower, 'POST', '/fx/convert', { quoteId: quote.body?.id }, idem('fx'));
  const elig = await waitFor(async () => {
    const e = await api(borrower, 'GET', '/loans/eligibility');
    return e.body?.eligible ? e.body : null;
  }, 120_000, 5_000);
  check('a borrower with a short, real history is eligible — score and every factor shown', Boolean(elig), elig ? `score ${elig.score}, band ${elig.band}, limit ${elig.limit}` : 'never eligible');
  const b0 = await pkr(borrower);
  const loan = await api(borrower, 'POST', '/loans', { amount: '1000', acceptTerms: true }, idem('loan1'));
  check('Rs 1,000 disbursed; Rs 1,050 to repay in two halves', loan.body?.status === 'active' && loan.body?.total === '1050.00' && loan.body?.installments?.length === 2, `HTTP ${loan.status}`);
  check('the wallet + Rs 1,000.00', (await pkr(borrower)) - b0 === 100_000n);
  const one = await api(borrower, 'POST', `/loans/${loan.body?.id}/repay`, { mode: 'installment' }, idem('r1'));
  check('the first half: Rs 525.00, Rs 525.00 left', one.body?.outstanding === '525.00', `outstanding ${one.body?.outstanding}`);
  const all = await api(borrower, 'POST', `/loans/${loan.body?.id}/repay`, { mode: 'full' }, idem('r2'));
  check('the rest — repaid', all.body?.status === 'repaid' && all.body?.outstanding === '0.00', all.body?.status);

  heading('5. A loan left unpaid: overdue, a late fee, default and write-off (S41), then repaid (S42)');
  if (!shortDay) {
    say('  skip on a 60-second day this takes an hour; the integration suite walks it on a fake clock');
  } else {
  const loan2 = await api(borrower, 'POST', '/loans', { amount: '1000', acceptTerms: true }, idem('loan2'));
  check('a second loan, now the first is repaid', loan2.body?.status === 'active', `HTTP ${loan2.status} ${loan2.body?.error?.message ?? ''}`);
  const overdue = await waitFor(async () => {
    const l = await api(borrower, 'GET', `/loans/${loan2.body?.id}`);
    return l.body?.status === 'overdue' ? l.body : null;
  }, (20 * day + 30) * 1000, 3_000);
  check('the first half passes its date unpaid: overdue, with the Rs 100 late fee once', overdue && overdue.lateFeeDue === '100.00', overdue ? `outstanding ${overdue.outstanding}, late fee ${overdue.lateFeeDue}` : 'never overdue');
  const defaulted = await waitFor(async () => {
    const l = await api(borrower, 'GET', `/loans/${loan2.body?.id}`);
    return l.body?.status === 'defaulted' ? l.body : null;
  }, (65 * day + 60) * 1000, 5_000);
  check('30 days after the final due date: defaulted, the principal written off', defaulted && defaulted.writtenOff === '1000.00', defaulted ? `written off ${defaulted.writtenOff}` : 'never defaulted');
  const blocked = await api(borrower, 'GET', '/loans/eligibility');
  check('no new loan while it is unpaid', (blocked.body?.reasons ?? []).includes('loan_in_default'), (blocked.body?.reasons ?? []).join(', '));
  const port = await api(reviewer, 'GET', '/admin/loans');
  check('the loans receivable reconciles with the ledger after the write-off', port.body?.receivable?.matches === true, JSON.stringify(port.body?.receivable ?? {}));
  const back = await api(borrower, 'POST', `/loans/${loan2.body?.id}/repay`, { mode: 'full' }, idem('r3'));
  check('repaid after default: recovered, the loss credited back', back.body?.status === 'recovered', `HTTP ${back.status} ${back.body?.status ?? back.body?.error?.message}`);
  const after = await api(borrower, 'GET', '/loans/eligibility');
  const past = (after.body?.factors ?? []).find((f) => f.key === 'past_default');
  check('the score remembers it: −100 for a past default', past?.points === -100, past ? `${past.points}: ${past.detail}` : 'no factor');
  }

  heading('6. What operations sees (M07 §9)');
  const loansMetric = await metric('finfusion_engagement_loans_total');
  check(
    shortDay ? 'loans disbursed and defaulted are counted' : 'loans disbursed are counted',
    (loansMetric ?? []).some((m) => /event="disbursed"/.test(m.line) && m.value > 0) && (!shortDay || (loansMetric ?? []).some((m) => /event="defaulted"/.test(m.line) && m.value > 0)),
  );
  const paid = await metric('finfusion_engagement_rewards_paid_rupees_total');
  check('cashback spend is counted', (paid ?? []).some((m) => /kind="cashback"/.test(m.line) && m.value > 0));
  const floatTotal = await metric('finfusion_engagement_agent_float_total_rupees');
  check('agent float health is exported', (floatTotal ?? []).some((m) => m.value > 0), (floatTotal ?? [])[0]?.line);

  heading('7. The ledger');
  const inv = await ledgerInvariant();
  check('debits equal credits in every asset after the whole walk', inv.ok, inv.why);
} catch (e) {
  fail++;
  say(`  FAIL the walk stopped: ${e.message}`);
  console.error(e);
}

const verdict = fail ? 'FAIL' : 'PASS';
say(`\n${verdict} — ${pass}/${pass + fail} checks`);

// A walk on the normal 60-second day (the one verify-all.ps1 runs) skips the
// default leg, so it checks everything else without replacing the transcript
// of the full walk.
if (!fullWalk && !fail) {
  console.log('  (the default leg was skipped, so docs/demos/phase-7-acceptance.md is kept as it is)\n');
  process.exit(0);
}

writeFileSync(
  REPORT,
  `# Phase 7 — acceptance walk\n\n` +
    `Generated by \`scripts/verify-phase7-acceptance.mjs\` against a running stack. This is the\n` +
    `evidence for P07's Definition of Done line 1, *"Acceptance pass"*: every clause of P07\n` +
    `§Acceptance Criteria — agent cash-in credits customer + posts commission; a cashback\n` +
    `campaign pays out; monthly statement PDF is correct; nano-loan disburses and repays (and\n` +
    `handles a default) — with the money checked to the paisa and the ledger's invariant at\n` +
    `both ends. Run on a 5-second sandbox day (ENGAGEMENT_SANDBOX_DAY_SECONDS=5) so the default\n` +
    `comes in minutes rather than an hour.\n\n` +
    `Run: \`node scripts/verify-phase7-acceptance.mjs\`\n\n` +
    `\`\`\`\n${lines.join('\n')}\n\`\`\`\n`,
  'utf8',
);
console.log('  → docs/demos/phase-7-acceptance.md\n');
process.exit(fail ? 1 : 0);
