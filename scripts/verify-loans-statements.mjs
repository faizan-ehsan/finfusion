/**
 * Live walk for M07's statements (P7.4) and nano-loan (P7.5) through the gateway.
 *
 *   node scripts/verify-loans-statements.mjs
 *
 * A fresh account is refused a loan — 403, with every factor of its score —
 * then builds a short, real history (a friend's payments, a currency
 * conversion), is scored again on the sandbox clock (ADR-018 §5), borrows,
 * repays an installment and then the rest, and the receivable reconciles with
 * the ledger. The same account then gets its e-statement, tax summary (PDF and
 * CSV) and a proof-of-funds letter, which anyone can verify without signing in.
 *
 * The overdue and default paths need half an hour and an hour of sandbox time;
 * the integration suite walks them on a fake clock, and the acceptance walk
 * shows them live.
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
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
  });
  const type = res.headers.get('content-type') ?? '';
  const buf = Buffer.from(await res.arrayBuffer());
  let body = null;
  if (type.includes('json')) {
    try {
      body = JSON.parse(buf.toString('utf8'));
    } catch {
      body = null;
    }
  }
  return { status: res.status, body, buf, type, headers: res.headers };
}
const idem = (p) => ({
  'idempotency-key': `${p}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
});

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

async function main() {
  console.log('M07 nano-loan and statements — live walk through the gateway\n');
  const tag = `bor${Date.now().toString(36)}`;
  const borrower = await freshUser({ prefix: 'borrower', tag });
  const H = borrower.headers;

  console.log('1. A new account cannot borrow, and is told why');
  const first = await req('/loans/eligibility', { headers: H });
  check(
    'eligibility answers with a score and its factors',
    typeof first.body?.score === 'number' && (first.body?.factors ?? []).length >= 5,
    `score ${first.body?.score}, band ${first.body?.band}`,
  );
  check('not eligible yet', first.body?.eligible === false, (first.body?.reasons ?? []).join(', '));
  const refused = await req('/loans', {
    method: 'POST',
    headers: { ...H, ...idem('loan0') },
    body: JSON.stringify({ amount: '1000', acceptTerms: true }),
  });
  check(
    'POST /loans is 403',
    refused.status === 403 && refused.body?.error?.details?.[0]?.issue === 'ineligible',
    `HTTP ${refused.status}`,
  );

  console.log(
    '\n2. A short, real history: a friend pays them twenty times; they convert dollars to rupees',
  );
  const friend = await freshUser({ prefix: 'lender-friend' });
  const FH = await stepUp(friend.headers);
  let sent = 0;
  for (let i = 0; i < 20; i++) {
    const r = await req('/payments/p2p', {
      method: 'POST',
      headers: { ...FH, ...idem(`p2p${i}`) },
      body: JSON.stringify({ to: `@${tag}`, asset: 'PKR', amount: '50.00' }),
    });
    if (r.body?.status === 'settled') sent++;
  }
  check('twenty payments arrive', sent === 20, `${sent} settled`);
  const quote = await req('/fx/quote', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '2000' }),
  });
  const conv = await req('/fx/convert', {
    method: 'POST',
    headers: { ...H, ...idem('fx') },
    body: JSON.stringify({ quoteId: quote.body?.id }),
  });
  check('USD 2,000 converted to PKR', conv.status < 300, `HTTP ${conv.status}`);
  // Two sandbox days (two minutes) of age for the score.
  await sleep(125_000);

  console.log('\n3. Scored again on the sandbox clock, they can borrow');
  const elig = await req('/loans/eligibility', { headers: H });
  check(
    'eligible, with a band and a limit',
    elig.body?.eligible === true,
    `score ${elig.body?.score}, band ${elig.body?.band}, limit ${elig.body?.limit}; ${(elig.body?.factors ?? []).map((f) => `${f.key} ${f.points}`).join(', ')}`,
  );
  const before = await pkr(H);
  const loan = await req('/loans', {
    method: 'POST',
    headers: { ...H, ...idem('loan') },
    body: JSON.stringify({ amount: '1000', acceptTerms: true }),
  });
  check(
    'the loan pays out (S39)',
    loan.body?.status === 'active' && loan.body?.total === '1050.00',
    `HTTP ${loan.status} ${loan.body?.error?.message ?? ''}`,
  );
  check('the wallet +1,000.00', Math.abs((await pkr(H)) - before - 1000) < 0.001);
  check(
    'two installments, 15 and 30 sandbox days out',
    loan.body?.installments?.length === 2 && loan.body?.dayLengthSeconds === 60,
    (loan.body?.installments ?? []).map((i) => `${i.seq}: ${i.amount} by ${i.dueAt}`).join('; '),
  );
  const again = await req('/loans', {
    method: 'POST',
    headers: { ...H, ...idem('loan2') },
    body: JSON.stringify({ amount: '1000', acceptTerms: true }),
  });
  check(
    'a second loan is refused while this one is open',
    again.body?.error?.details?.[0]?.issue === 'open_loan',
    again.body?.error?.message,
  );

  console.log('\n4. Repaid: an installment, then the rest (S40)');
  const one = await req(`/loans/${loan.body?.id}/repay`, {
    method: 'POST',
    headers: { ...H, ...idem('repay1') },
    body: JSON.stringify({ mode: 'installment' }),
  });
  check(
    'the first installment',
    one.body?.outstanding === '525.00' && one.body?.status === 'active',
    `outstanding ${one.body?.outstanding}`,
  );
  const all = await req(`/loans/${loan.body?.id}/repay`, {
    method: 'POST',
    headers: { ...H, ...idem('repay2') },
    body: JSON.stringify({ mode: 'full' }),
  });
  check(
    'the rest — the loan is repaid',
    all.body?.status === 'repaid' && all.body?.outstanding === '0.00',
    `status ${all.body?.status}`,
  );
  // The notice travels engagement's outbox → the bus → notifications, so it is
  // waited for rather than read once: on a stack busy catching up after a
  // restart the relay can be a few seconds behind the repayment.
  let told = false;
  for (let i = 0; i < 40 && !told; i++) {
    const notes = await req('/notifications', { headers: H });
    told = (notes.body?.data ?? []).some((n) => /loan in your wallet/i.test(n.title ?? ''));
    if (!told) await sleep(750);
  }
  check('the borrower was told the loan arrived', told);

  console.log('\n5. The platform side (admin #53)');
  const reviewer = await freshUser({ prefix: 'loan-reviewer' });
  const port = await req('/admin/loans', { headers: reviewer.headers });
  check(
    'the receivable reconciles with the ledger',
    port.body?.receivable?.matches === true,
    JSON.stringify(port.body?.receivable ?? {}),
  );
  const cfg = await req('/admin/loans/score-config', { headers: reviewer.headers });
  check(
    'the score rules are published',
    cfg.body?.version === 'v0-rules' && cfg.body?.bands?.length === 5,
  );

  console.log('\n6. Statements (P7.4): the e-statement, the tax summary, a proof-of-funds letter');
  const now = new Date(Date.now() + 5 * 3600_000);
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const st = await req('/statements/generate', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ asset: 'PKR', month }),
  });
  check(
    'this month’s statement, from the ledger',
    st.status === 201 && st.body?.lines >= 23,
    `opening ${st.body?.opening}, in ${st.body?.moneyIn}, out ${st.body?.moneyOut}, closing ${st.body?.closing}, ${st.body?.lines} lines`,
  );
  const wallet = await pkr(H);
  check(
    'its closing balance is the wallet’s',
    Math.abs(Number(st.body?.closing) - wallet) < 0.001,
    `${st.body?.closing} vs ${wallet}`,
  );
  const pdf = await req(`/statements/${st.body?.id}/download`, { headers: H });
  check(
    'the PDF downloads',
    pdf.status === 200 && pdf.buf.subarray(0, 5).toString('latin1') === '%PDF-',
    `${pdf.buf.length} bytes`,
  );
  const other = await req(`/statements/${st.body?.id}/download`, { headers: friend.headers });
  check('and only for its owner', other.status === 404, `HTTP ${other.status}`);
  const fy = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const tax = await req('/statements/tax-summary', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ asset: 'PKR', year: String(fy) }),
  });
  check(
    'the tax summary',
    tax.status === 201 && (tax.body?.buckets ?? []).length > 0,
    (tax.body?.buckets ?? []).map((b) => `${b.name} +${b.in}/-${b.out}`).join('; '),
  );
  const csv = await req(`/statements/tax-summary.csv?asset=PKR&year=${fy}`, { headers: H });
  check(
    'and its CSV',
    csv.type.startsWith('text/csv') && csv.buf.toString('utf8').startsWith('section,name'),
    csv.type,
  );
  const pof = await req('/statements/proof-of-funds', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ asset: 'PKR', purpose: 'Demo', addressee: 'FYP evaluators' }),
  });
  check(
    'a proof-of-funds letter with a reference',
    /^PF-\d{4}-\d{4}$/.test(pof.body?.verificationCode ?? ''),
    pof.body?.verificationCode,
  );
  const verified = await req(`/statements/verify/${pof.body?.verificationCode}`);
  check(
    'anyone can verify it, without signing in',
    verified.body?.valid === true && verified.body?.total?.length > 0,
    JSON.stringify(verified.body),
  );

  console.log(
    failures ? `\n${failures} check(s) FAILED` : '\nAll loan and statement checks passed',
  );
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
