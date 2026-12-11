/**
 * Checks that the web client and the API actually agree.
 *
 *   node scripts/verify-contracts.mjs
 *
 * ## Why this exists
 *
 * P3.9 shipped five separate client/server mismatches, and every one of them
 * survived `tsc --noEmit`, a production build, and a 16-route render check:
 *
 *   - `/payments/request` takes `from`; the client sent `to`      → 400 always
 *   - `/payments/split` takes `participants`; the client sent `to` → 400 always
 *   - `/payments/favorites` returns `Counterparty`; the client
 *     read it as `Contact`                                        → /send threw
 *   - `/transfers/bank` takes `note`; the client declared
 *     `reference`                                                 → 400 if used
 *   - `/links` returns `linkId`; the client read `id`             → /links/undefined
 *
 * TypeScript cannot catch any of these. The lie is in the annotation on the
 * fetch, and past that point every consumer type-checks perfectly against a
 * shape the server never sends. Service tests cannot catch them either: they
 * post the correct shape directly, so they prove the server works while saying
 * nothing about whether the client speaks the same dialect.
 *
 * So this asks the running API for real responses and asserts the fields the
 * client actually reads are present and of the right type. It is deliberately
 * shallow — presence and type, not validation. The bugs above were all "this
 * field does not exist", and a check that catches those cheaply beats a schema
 * nobody maintains.
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

let failures = 0;
let checks = 0;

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

/**
 * `spec` maps a field name to `'string' | 'number' | 'boolean' | 'object'`,
 * optionally suffixed `?` (may be absent) or `|null` (may be null).
 */
function check(label, value, spec) {
  checks++;
  if (value === undefined || value === null) {
    console.log(`  FAIL ${label}: no object to check`);
    failures++;
    return;
  }
  const wrong = [];
  for (const [field, rule] of Object.entries(spec)) {
    const optional = rule.includes('?');
    const nullable = rule.includes('|null');
    const type = rule.replace('?', '').replace('|null', '');
    const v = value[field];

    if (v === undefined) {
      if (!optional) wrong.push(`${field}: missing (expected ${type})`);
      continue;
    }
    if (v === null) {
      if (!nullable) wrong.push(`${field}: null (expected ${type})`);
      continue;
    }
    const actual = Array.isArray(v) ? 'object' : typeof v;
    if (actual !== type) wrong.push(`${field}: ${actual} (expected ${type})`);
  }

  if (wrong.length === 0) {
    console.log(`  ok   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}`);
    for (const w of wrong) console.log(`         ${w}`);
    console.log(`         got: ${Object.keys(value).join(', ')}`);
  }
}

/** A checksum-valid Pakistani IBAN for a bank that is not FinFusion. */
function validIban(bankCode, account) {
  const bban = `${bankCode}${account}`;
  const digits = `${bban}PK00`
    .split('')
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join('');
  let rem = 0;
  for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  return `PK${String(98 - rem).padStart(2, '0')}${bban}`;
}

/** Asserts a request the client makes is at least *accepted* by the API. */
async function accepts(label, path, body, headers = {}) {
  checks++;
  const { status, body: res } = await req(path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  // A 4xx that is *not* a shape complaint is fine — a business rule refusing the
  // call still proves the fields were understood. But the reason is always
  // printed: a silent "ok (400)" is how a real mismatch hides behind a helper
  // that was only looking for particular words.
  const shapeError =
    status === 400 &&
    /should not exist|must be|should not be empty|required/i.test(
      JSON.stringify(res?.error?.details ?? ''),
    );
  if (shapeError) {
    failures++;
    console.log(`  FAIL ${label}: ${JSON.stringify(res.error.details)}`);
  } else if (status >= 400) {
    console.log(`  ok   ${label} — fields accepted, refused ${status} ${res?.error?.code}`);
    console.log(`         "${res?.error?.message}"`);
  } else {
    console.log(`  ok   ${label} (${status})`);
  }
}

const main = async () => {
  const login = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'ayesha@finfusion.local', password: PASSWORD }),
  });
  if (login.status >= 400) {
    console.error('\nCannot sign in as @ayesha — run `node scripts/seed.js` first.\n');
    process.exit(1);
  }
  const H = { authorization: `Bearer ${login.body.accessToken}` };

  console.log('\nFinFusion — client/server contract check\n');

  // --- Directory ------------------------------------------------------------
  console.log('directory');
  const counterparty = {
    userId: 'string',
    displayName: 'string',
    tag: 'string|null',
    lastAt: 'string|null',
    count: 'number',
    direction: 'string|null',
    favorite: 'boolean',
  };
  for (const path of ['/payments/favorites', '/payments/recents']) {
    const { body } = await req(path, { headers: H });
    check(path, body?.data?.[0], counterparty);
  }

  // --- Activity -------------------------------------------------------------
  console.log('\nactivity');
  const { body: activity } = await req('/activity?limit=5', { headers: H });
  check('/activity', activity?.data?.[0], {
    id: 'string',
    kind: 'string',
    direction: 'string',
    status: 'string',
    asset: 'string',
    amount: 'string',
    fee: 'string',
    total: 'string',
    from: 'object',
    to: 'object',
    counterparty: 'string',
    note: 'string|null',
    occurredAt: 'string',
    entryId: 'string|null',
    category: 'string',
  });
  check('/activity .meta', activity?.meta, { nextCursor: 'string|null', hasMore: 'boolean' });
  check('/activity[0].from', activity?.data?.[0]?.from, {
    name: 'string',
    detail: 'string|null',
    isSelf: 'boolean',
  });

  // --- Links ----------------------------------------------------------------
  console.log('\nlinks');
  const { body: links } = await req('/links?limit=5', { headers: H });
  check('/links', links?.data?.[0], {
    linkId: 'string',
    url: 'string',
    asset: 'string',
    amount: 'string|null',
    reusable: 'boolean',
    status: 'string',
    title: 'string|null',
    paidCount: 'number',
    paidTotal: 'string',
    createdAt: 'string',
  });

  // --- Transfers ------------------------------------------------------------
  console.log('\ntransfers');
  const { body: transfers } = await req('/transfers?limit=5', { headers: H });
  check('/transfers', transfers?.data?.[0], {
    id: 'string',
    rail: 'string',
    status: 'string',
    asset: 'string',
    amount: 'string',
    fee: 'string',
    total: 'string',
    beneficiary: 'object',
    externalRef: 'string|null',
    etaAt: 'string|null',
    failureReason: 'string|null',
    createdAt: 'string',
    timeline: 'object',
  });
  check('/transfers[0].beneficiary', transfers?.data?.[0]?.beneficiary, {
    iban: 'string',
    formatted: 'string',
    title: 'string',
    bank: 'string|null',
  });

  // --- Schedules ------------------------------------------------------------
  console.log('\nschedules');
  const { body: schedules } = await req('/scheduled?limit=5', { headers: H });
  check('/scheduled', schedules?.data?.[0], {
    id: 'string',
    status: 'string',
    name: 'string|null',
    summary: 'string',
    asset: 'string',
    amount: 'string',
    recipient: 'object',
    occurrences: 'number',
  });

  // --- Requests -------------------------------------------------------------
  console.log('\nrequests');
  const { body: requests } = await req('/payments/requests?limit=5', { headers: H });
  const first = requests?.data?.[0];
  check('/payments/requests', first, {
    id: 'string',
    kind: 'string',
    status: 'string',
    asset: 'string',
    total: 'string',
    paidTotal: 'string',
    splitMethod: 'string|null',
    note: 'string|null',
    requesterUserId: 'string',
    requesterName: 'string|null',
    expiresAt: 'string|null',
    createdAt: 'string',
    items: 'object',
  });
  check('/payments/requests[0].items[0]', first?.items?.[0], {
    id: 'string',
    payeeUserId: 'string|null',
    payeeName: 'string|null',
    amount: 'string',
    status: 'string',
    paymentId: 'string|null',
    reminderCount: 'number',
  });

  // --- Own identity ---------------------------------------------------------
  // `/receive` shows the user their own @tag, IBAN and QR. It read `tag` off
  // this endpoint, which never sent one — so it told everybody to go and choose
  // a tag they already had.
  console.log('\nidentity');
  const { body: profile } = await req('/profile', { headers: H });
  check('/profile', profile, { data: 'object', tag: 'string|null' });
  const { body: iban } = await req('/transfers/bank/my-iban', { headers: H });
  check('/transfers/bank/my-iban', iban, { iban: 'string', title: 'string' });

  // --- Bank rails -----------------------------------------------------------
  // Both of these were wrong, and both broke `/transfer/bank` outright: the
  // quote key is `rails` (the client read `options`, got undefined), and the
  // per-rail `available` flag the selector gated on has never existed — so no
  // rail could be chosen and the transfer could not be sent.
  console.log('\nbank rails');
  const { body: quote } = await req('/transfers/bank/quote?asset=USD&amount=100.00', {
    headers: H,
  });
  check('/transfers/bank/quote', quote, {
    asset: 'string',
    amount: 'string',
    rails: 'object',
  });
  check('/transfers/bank/quote .rails[0]', quote?.rails?.[0], {
    rail: 'string',
    label: 'string',
    description: 'string',
    fee: 'string',
    total: 'string',
    etaSeconds: 'number',
    maxUsd: 'string',
  });

  const { body: fetched } = await req('/transfers/bank/title-fetch', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ iban: validIban('HABB', '0000001234567890') }),
  });
  check('/transfers/bank/title-fetch', fetched, {
    iban: 'string',
    formatted: 'string',
    title: 'string',
    bankName: 'string',
    internal: 'boolean',
  });

  // --- Request bodies the client sends --------------------------------------
  // These are the shapes the screens actually post. A rejected *field* here is
  // the exact failure that made /request unusable in both of its modes.
  console.log('\nrequest bodies');
  await accepts(
    'POST /payments/request  (from[])',
    '/payments/request',
    { from: ['@bilal'], asset: 'USD', amount: '1.00', note: 'contract check' },
    { ...H, 'idempotency-key': `contract-req-${Date.now()}` },
  );
  await accepts(
    'POST /payments/split    (participants[], includeMe)',
    '/payments/split',
    {
      participants: [{ from: '@bilal' }, { from: '@sana' }],
      asset: 'USD',
      total: '3.00',
      includeMe: true,
      note: 'contract check',
    },
    { ...H, 'idempotency-key': `contract-split-${Date.now()}` },
  );
  await accepts(
    'POST /transfers/bank    (note, confirmedTitle)',
    '/transfers/bank',
    {
      // Computed, not copied: the IBAN in the DTO's own `@ApiProperty` example
      // fails its checksum, so pasting it tests the validator rather than the
      // field names this check is about.
      iban: validIban('HABB', '0000001234567890'),
      asset: 'USD',
      amount: '1.00',
      rail: 'instant',
      note: 'contract check',
      confirmedTitle: 'Someone Else',
    },
    { ...H, 'idempotency-key': `contract-bank-${Date.now()}` },
  );

  console.log(
    `\n${failures === 0 ? 'PASS' : 'FAIL'} — ${checks - failures}/${checks} contract checks\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
};

main().catch((e) => {
  console.error(
    /fetch failed|ECONNREFUSED/i.test(e.message)
      ? `\nNothing is listening on ${GW} — start the stack first.\n`
      : `\n${e.stack}\n`,
  );
  process.exit(1);
});
