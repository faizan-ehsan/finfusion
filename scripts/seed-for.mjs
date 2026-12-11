/**
 * Points the demo cast at whoever is actually running the demo.
 *
 *   node scripts/seed-for.mjs @faizan212
 *
 * `seed.js` gives Ayesha, Bilal, Sana and Usman a rich history with each other,
 * which is useless if you signed in as yourself: every list renders its empty
 * state, and an empty list hides most of what a review is for.
 *
 * This has the cast pay *you* and ask you for money, so `/activity`,
 * `/activity/[id]`, `/receipts/[id]`, `/request/[id]` and the recipient picker
 * all have real rows. It only ever uses the cast's own credentials — your
 * account is a recipient here, never something this script signs into.
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

const target = process.argv[2];
if (!target?.startsWith('@')) {
  console.error('\nUsage: node scripts/seed-for.mjs @yourtag\n');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(url, opts = {}) {
  const res = await fetch(url, {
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
}

async function must(url, opts = {}) {
  const { status, body } = await req(url, opts);
  if (status >= 400) throw new Error(`${opts.method ?? 'GET'} ${url} -> ${status} ${JSON.stringify(body)}`);
  return body;
}

const key = (p) => `seedfor-${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Signs in one cast member and steps up, riding out the 5/min throttle. */
async function actor(tag) {
  const { accessToken } = await must(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email: `${tag}@finfusion.local`, password: PASSWORD }),
  });
  const H = { authorization: `Bearer ${accessToken}` };

  for (let attempt = 0; ; attempt++) {
    const { status, body } = await req(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (status < 400) return { ...H, authorization: `Bearer ${body.accessToken}` };
    if (status !== 429 || attempt >= 4) throw new Error(`step-up ${status} for @${tag}`);
    if (attempt === 0) console.log(`    (@${tag} step-up throttled — waiting)`);
    await sleep(20_000);
  }
}

const main = async () => {
  console.log(`\nFinFusion — giving ${target} something to look at\n`);

  const resolved = await must(`${GW}/profile/resolve?handle=${encodeURIComponent(target)}`, {
    headers: await actor('ayesha').then((h) => ({ authorization: h.authorization })),
  }).catch(() => null);
  if (resolved) console.log(`  paying ${resolved.displayName} (${target})\n`);

  // Money in, from three different people, so the feed has variety and the
  // picker has more than one recent.
  const payments = [
    ['bilal', '340.00', 'Freelance invoice'],
    ['sana', '75.25', 'Lunch + taxi'],
    ['usman', '1200.00', 'Laptop — as agreed'],
    ['bilal', '22.50', 'Coffee round'],
  ];
  for (const [who, amount, note] of payments) {
    const H = await actor(who);
    await must(`${GW}/payments/p2p`, {
      method: 'POST',
      headers: { ...H, 'idempotency-key': key('p2p') },
      body: JSON.stringify({ to: target, asset: 'USD', amount, note }),
    });
    console.log(`  + @${who} paid you ${amount} USD — ${note}`);
  }

  // An incoming request, so /request/[id] has something pending to decide on.
  const sana = await actor('sana');
  const request = await must(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...sana, 'idempotency-key': key('req') },
    body: JSON.stringify({
      from: [target],
      asset: 'USD',
      amount: '85.00',
      note: 'Concert ticket I bought you',
      expiresInDays: 14,
    }),
  });
  console.log(`  + @sana is asking you for 85.00 USD  (/request/${request.id})`);

  // A split you are part of — the shape with a progress bar.
  const ayesha = await actor('ayesha');
  const split = await must(`${GW}/payments/split`, {
    method: 'POST',
    headers: { ...ayesha, 'idempotency-key': key('split') },
    body: JSON.stringify({
      participants: [{ from: target }, { from: '@bilal' }, { from: '@usman' }],
      asset: 'USD',
      total: '600.00',
      includeMe: true,
      note: 'Weekend trip — 4 ways',
    }),
  });
  console.log(`  + @ayesha split a 600.00 USD bill with you  (/request/${split.id})`);

  console.log('\n  Reload http://localhost:3000/activity\n');
};

main().catch((e) => {
  console.error(`\nseed-for failed: ${e.message}\n`);
  process.exit(1);
});
