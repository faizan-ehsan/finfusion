/**
 * Seeds the local stack with a small cast of demo users, their @tags, virtual
 * IBANs and address books (M03 §5, P03 "Seed sample contacts + IBANs").
 *
 *   node scripts/seed.js      # or: make seed / pnpm run seed
 *
 * Re-runnable: an account that already exists is signed in rather than
 * recreated, and contacts are reconciled by name instead of blindly appended.
 * A seed you cannot run twice is one people stop running.
 *
 * Everything goes through the public API rather than SQL. Writing rows directly
 * would let the seed produce states the application cannot — a user with no
 * wallet, an IBAN with no owner — and those are precisely the states that make
 * a demo fail in a way nobody can reproduce.
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

/**
 * A fixed cast, so a screenshot taken today matches one taken next week and
 * `@ayesha` means the same person in every walkthrough.
 */
const CAST = [
  { tag: 'ayesha', name: 'Ayesha Khan', phone: '+923001234567' },
  { tag: 'bilal', name: 'Bilal Ahmed', phone: '+923001234568' },
  { tag: 'sana', name: 'Sana Malik', phone: '+923001234569' },
  { tag: 'usman', name: 'Usman Raza', phone: '+923001234570' },
];

/** Who keeps whom, and who is starred. Deliberately asymmetric: a real address
 *  book is not a complete graph, and "recents" looks wrong when it is. */
const ADDRESS_BOOK = {
  ayesha: [
    { tag: 'bilal', favorite: true },
    { tag: 'sana', favorite: true },
    { tag: 'usman', favorite: false },
  ],
  bilal: [
    { tag: 'ayesha', favorite: true },
    { tag: 'sana', favorite: false },
  ],
  sana: [{ tag: 'ayesha', favorite: true }],
  usman: [
    { tag: 'ayesha', favorite: false },
    { tag: 'bilal', favorite: false },
  ],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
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
  if (status >= 400) {
    throw new Error(`${opts.method ?? 'GET'} ${url} -> ${status} ${JSON.stringify(body)}`);
  }
  return body;
}

/** Signs up, or signs in if the account is already there. */
async function account(email) {
  const signup = await req(`${GW}/auth/signup`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (signup.status < 400) {
    return { userId: signup.body.userId, token: signup.body.tokens.accessToken, fresh: true };
  }
  // Already seeded on an earlier run.
  const login = await must(`${GW}/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return { userId: login.userId ?? null, token: login.accessToken, fresh: false };
}

/**
 * Pushes a new account through KYC to tier 1, which is what triggers demo
 * funding. The document and liveness checks are simulated and *probabilistic*,
 * so both are retried — a seed that fails one run in five because a fake
 * quality score came back low is worse than no seed.
 */
async function approve(H) {
  let approved = null;
  for (let attempt = 0; attempt < 15 && !approved; attempt++) {
    const c = await must(`${GW}/kyc/cases`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });
    const doc = await must(`${GW}/kyc/cases/${c.id}/documents`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        docType: 'cnic_or_passport',
        storageKey: `seed-${attempt}-${Math.random()}`,
      }),
    });
    if (doc.qualityOk) approved = c;
  }
  if (!approved) throw new Error('KYC document quality never passed');

  for (let i = 0; i < 15; i++) {
    const l = await must(`${GW}/kyc/cases/${approved.id}/liveness`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ selfieKey: `seed-selfie-${i}-${Math.random()}` }),
    });
    if (l.passed) break;
  }
  await must(`${GW}/kyc/cases/${approved.id}/submit`, { method: 'POST', headers: H, body: '{}' });
}

/** Demo funding is asynchronous (KYC approval → outbox → relay → money). */
async function waitForFunding(H) {
  for (let i = 0; i < 90; i++) {
    const w = await must(`${GW}/wallets`, { headers: H });
    const usd = (w.data ?? []).find((x) => x.asset === 'USD');
    if (usd && Number(usd.available) > 0) return usd.available;
    await sleep(500);
  }
  return null;
}

/**
 * A short-lived step-up token, exchanged for the demo password.
 *
 * Schedules and bank transfers require recent proof of identity — the whole
 * point of a standing instruction is that it runs when nobody is watching. The
 * seed has to satisfy that the same way the UI does rather than around it,
 * because a seed that takes a shortcut past an auth gate stops being evidence
 * that the gate works.
 */
async function stepUp(H) {
  // The server decides the factor; the client does not get to pick the weaker
  // one. Asking first means this keeps working when a seeded account gains TOTP
  // instead of silently failing with a password the server stopped accepting.
  const { method } = await must(`${GW}/auth/step-up`, { headers: H });
  if (method !== 'password') {
    throw new Error(`step-up needs '${method}', which the seed cannot produce`);
  }
  // Verification is throttled to 5 attempts a minute, which is correct — it
  // checks a 6-digit code — and which a re-run of this seed trips easily. Riding
  // out the window beats both failing and asking for the limit to be raised.
  for (let attempt = 0; ; attempt++) {
    const { status, body } = await req(`${GW}/auth/step-up`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (status < 400) return { authorization: `Bearer ${body.accessToken}` };
    if (status !== 429 || attempt >= 4) {
      throw new Error(`step-up failed: ${status} ${JSON.stringify(body)}`);
    }
    if (attempt === 0) console.log('    (step-up throttled — waiting out the window)');
    await sleep(20_000);
  }
}

const key = (p) => `seed-${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Builds a checksum-valid IBAN for a bank that is *not* FinFusion.
 *
 * The seed originally sent its bank transfers to another seeded user's IBAN,
 * and the service rightly refused: "That account is on FinFusion — send it
 * directly instead, instantly and free." Routing an internal account over the
 * bank rails would charge a fee and add a settlement delay for nothing.
 *
 * The check digits are computed rather than hardcoded so the bank and account
 * can be changed without silently producing an IBAN that fails validation for
 * a reason that has nothing to do with what the seed is demonstrating.
 */
function externalIban(bankCode, account) {
  const bban = `${bankCode}${account}`;
  const digits = `${bban}PK00`
    .split('')
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join('');
  let rem = 0;
  for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  return `PK${String(98 - rem).padStart(2, '0')}${bban}`;
}

/**
 * Seeds actual money movement, not just people.
 *
 * ## Why this is here and not left to the demo operator
 *
 * Contacts and IBANs make the app *populated*; they do not make it
 * *exercisable*. Every list screen renders its empty state against a cast-only
 * seed, and an empty list hides the bugs that matter — truncation, alignment,
 * which of the two parties gets named, whether a status pill has a colour for
 * the status it was handed. Three of the last four defects found in this phase
 * were only visible with a row on the screen.
 *
 * ## Why the states are deliberately mixed
 *
 * Every payment settled is not a demo, it is a highlight reel. A request that
 * is still waiting, a link nobody has paid yet and a wire that has not landed
 * are the states a reviewer needs to see, so they are seeded on purpose.
 *
 * Idempotency is by fresh key per run: re-running deliberately adds more
 * history rather than deduplicating it. Rows are what this function is for, and
 * a second run producing an unchanged feed would look like a broken seed.
 */
async function seedMovement(people, byTag) {
  const [ayesha, bilal, sana, usman] = people;
  const out = [];

  // --- settled P2P, in both directions -------------------------------------
  // Both directions matter: the feed derives sender and recipient per row, and
  // a one-directional seed cannot tell a correct implementation from one that
  // always names the other party.
  const sends = [
    [bilal, '@ayesha', '120.00', 'Dinner at Kolachi'],
    [sana, '@ayesha', '45.50', 'Coffee ☕'],
    [ayesha, '@bilal', '80.00', 'Concert ticket'],
    [ayesha, '@usman', '250.00', 'Rent — my share'],
    [usman, '@ayesha', '15.75', 'Petrol'],
  ];
  // A first payment to a given recipient demands step-up ("First payment to
  // this recipient — please confirm it is you"), so the seed steps up rather
  // than working around it. One token per sender, minted once and reused: it is
  // the *proof* that is scoped to the person, not to the individual payment.
  const tokens = new Map();
  const asSender = async (person) => {
    if (!tokens.has(person.tag)) tokens.set(person.tag, await stepUp(person.H));
    return { ...person.H, ...tokens.get(person.tag) };
  };

  /**
   * Spends, or says why not.
   *
   * On a fresh stack every wallet has its demo funding. On one the live walks
   * have been running against, a seeded wallet can be nearly empty — and a
   * seed that stops at "insufficient funds" leaves everything after it unseeded
   * and exits as a failure, which is how a seed stops being run. A refusal for
   * want of money is reported and skipped; any other refusal still stops the
   * seed, because that one is a bug.
   */
  const skipped = [];
  const spend = async (who, what, url, opts) => {
    const r = await req(url, opts);
    if (r.status < 400) return true;
    if (r.body?.error?.code === 'insufficient_funds') {
      skipped.push(`@${who.tag}: ${what} (not enough USD left)`);
      return false;
    }
    throw new Error(`${opts.method ?? 'GET'} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
  };

  let sent = 0;
  for (const [from, to, amount, note] of sends) {
    const ok = await spend(from, `${amount} to ${to}`, `${GW}/payments/p2p`, {
      method: 'POST',
      headers: { ...(await asSender(from)), 'idempotency-key': key('p2p') },
      body: JSON.stringify({ to, asset: 'USD', amount, note }),
    });
    if (ok) sent++;
  }
  out.push(`${sent} settled payments`);

  // --- a request still awaiting a decision ---------------------------------
  await must(`${GW}/payments/request`, {
    method: 'POST',
    headers: { ...sana.H, 'idempotency-key': key('req') },
    body: JSON.stringify({
      from: ['@ayesha'],
      asset: 'USD',
      amount: '60.00',
      note: 'Your half of the gift',
      expiresInDays: 7,
    }),
  });

  // --- a split, which is the interesting shape: one request fanned out -----
  await must(`${GW}/payments/split`, {
    method: 'POST',
    headers: { ...ayesha.H, 'idempotency-key': key('split') },
    body: JSON.stringify({
      participants: [{ from: '@bilal' }, { from: '@sana' }, { from: '@usman' }],
      asset: 'USD',
      total: '400.00',
      note: 'Beach house — 4 ways',
      includeMe: true,
    }),
  });
  out.push('1 incoming request, 1 outgoing split');

  // --- payment links: one open-amount reusable, one fixed one-time ---------
  await must(`${GW}/links`, {
    method: 'POST',
    headers: { ...ayesha.H, 'idempotency-key': key('link') },
    body: JSON.stringify({ asset: 'USD', reusable: true, title: 'Tip jar' }),
  });
  await must(`${GW}/links`, {
    method: 'POST',
    headers: { ...ayesha.H, 'idempotency-key': key('link') },
    body: JSON.stringify({ asset: 'USD', amount: '300.00', title: 'Invoice 042' }),
  });
  out.push('2 payment links');

  // --- bank transfers on both rails ----------------------------------------
  // Instant settles, wire does not: the point of seeding both is to get a
  // pending row on the screen, which is the state the timeline exists to show.
  const su = await asSender(ayesha);
  const outside = externalIban('HABB', '0000001234567890');
  let transfers = 0;
  for (const [rail, amount, note] of [
    ['instant', '90.00', 'Utilities'],
    ['wire', '1200.00', 'Tuition instalment'],
  ]) {
    const ok = await spend(ayesha, `${amount} by ${rail} bank transfer`, `${GW}/transfers/bank`, {
      method: 'POST',
      headers: { ...su, 'idempotency-key': key('bank') },
      body: JSON.stringify({ iban: outside, asset: 'USD', amount, rail, note }),
    });
    if (ok) transfers++;
  }
  out.push(`${transfers} bank transfers (instant + wire)`);

  // --- a live standing instruction -----------------------------------------
  await must(`${GW}/scheduled`, {
    method: 'POST',
    headers: { ...su, 'idempotency-key': key('sched') },
    body: JSON.stringify({
      to: '@usman',
      asset: 'USD',
      amount: '250.00',
      freq: 'monthly',
      dayOfMonth: 1,
      hour: 9,
      minute: 0,
      timezone: 'Asia/Karachi',
      name: 'Rent',
    }),
  });
  out.push('1 monthly schedule');

  for (const line of skipped) out.push(`skipped — ${line}`);
  return out;
}

async function seedContacts(person, H, byTag) {
  const existing = await must(`${GW}/contacts`, { headers: H });
  const known = new Map((existing.data ?? []).map((c) => [c.name, c]));

  for (const entry of ADDRESS_BOOK[person.tag] ?? []) {
    const target = byTag.get(entry.tag);
    if (!target) continue;

    const already = known.get(target.name);
    if (already) {
      // Reconcile rather than duplicate — the favourite flag is the field most
      // likely to have been toggled by hand between runs.
      if (already.favorite !== entry.favorite) {
        await must(`${GW}/contacts/${already.id}`, {
          method: 'PATCH',
          headers: H,
          body: JSON.stringify({ favorite: entry.favorite }),
        });
      }
      continue;
    }

    await must(`${GW}/contacts`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        name: target.name,
        tag: target.tag,
        email: target.email,
        phone: target.phone,
        favorite: entry.favorite,
      }),
    });
  }
}

/**
 * A card for everyone in the cast (P05 §Database: "Seed sample cards").
 *
 * Added in P5.11. Until then the cards carousel was empty for every seeded
 * account, so the first thing any demo of Phase 5 did was issue a card — which
 * is a fine thing to demonstrate once and a poor thing to *have* to.
 *
 * Only for someone with no cards yet: the seed is re-runnable, and a second run
 * that issued a second card each time would turn the carousel into a pile.
 * Ayesha also gets a single-use card locked to Streamly and one settled
 * purchase, so the detail screen has a transaction to open and the disposable
 * type is on show without anyone having to find it.
 *
 * Through the public API like everything else here. The network routes need
 * an `Idempotency-Key`, and each call gets a fresh one.
 */
/**
 * The demo business P06 asks the seed for — "demo merchant + sample store +
 * plans" — so the merchant portal, the checkout and the subscription pages have
 * something to show on a fresh stack, and a customer has somewhere to pay.
 *
 * **Lahore Coffee Roasters**, owned by @bilal, verified through the same KYB
 * path a real business takes: details, owners, three documents, submit, and a
 * reviewer's approval. The reviewer is @ayesha — the admin console has no roles
 * until M13, and the owner must not decide their own case. Verified, it has a
 * live mode, so a seeded customer can buy from it on the web or the phone.
 *
 * Then the store: its checkout branding, three plans in each mode (a monthly
 * club with a free week, a yearly one, a fortnightly pick), a gift-card link
 * that takes 10–100 USD and a counter QR for the till. Everything is found by
 * name before it is made, so a second run changes nothing.
 *
 * The demo shop (`apps/demo-shop`) is the *sample store* in the other sense —
 * a merchant's own website on another origin — and has its own setup script,
 * because it needs a fresh owner and writes a test key to disk.
 */
const SHOP = {
  displayName: 'Lahore Coffee Roasters',
  legalName: 'Lahore Coffee Roasters (Private) Limited',
  owner: 'bilal',
  reviewer: 'ayesha',
};
const SHOP_PLANS = [
  { name: 'Coffee Club — monthly', description: 'A 250 g bag of this month’s roast, delivered.', amount: '4.99', interval: 'month', intervalCount: 1, trialDays: 7 },
  { name: 'Coffee Club — yearly', description: 'Twelve bags for the price of ten.', amount: '49.00', interval: 'year', intervalCount: 1, trialDays: 0 },
  { name: "Roaster's pick — fortnightly", description: 'Whatever the roaster is proudest of, every two weeks.', amount: '8.50', interval: 'week', intervalCount: 2, trialDays: 0 },
];
const SHOP_LINKS = [
  { kind: 'link', title: 'Gift card', description: 'A coffee gift card, any amount from 10 to 100 USD.', minAmount: '10.00', maxAmount: '100.00' },
  { kind: 'static_qr', title: 'Counter QR', description: 'Scan at the counter and enter the amount.', minAmount: '1.00', maxAmount: '50.00' },
];

async function seedMerchant(byTag) {
  const lines = [];
  const owner = byTag.get(SHOP.owner);
  const reviewer = byTag.get(SHOP.reviewer);
  if (!owner || !reviewer) return ['! the owner or the reviewer is not in the cast'];
  const H = owner.H;

  const mine = await must(`${GW}/merchants`, { headers: H });
  let shop = (mine.data ?? []).find((m) => m.displayName === SHOP.displayName);
  if (!shop) {
    shop = await must(`${GW}/merchants`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ displayName: SHOP.displayName, country: 'PK', defaultAsset: 'USD' }),
    });
    lines.push(`+ ${SHOP.displayName} (owner @${SHOP.owner})`);
  } else {
    lines.push(`= ${SHOP.displayName} (owner @${SHOP.owner})`);
  }
  const id = shop.id;

  // Verification, unless it is already live.
  let now = await must(`${GW}/merchants/${id}`, { headers: H });
  if (!now.liveEnabled) {
    if (now.kyb.status !== 'in_review') {
      await must(`${GW}/merchants/${id}`, {
        method: 'PATCH',
        headers: H,
        body: JSON.stringify({
          legalName: SHOP.legalName,
          businessType: 'company',
          mcc: '5499',
          website: 'https://lahore-coffee.example',
          supportEmail: 'hello@lahore-coffee.example',
          statementDescriptor: 'LAHORE COFFEE',
        }),
      });
      await must(`${GW}/merchants/${id}/owners`, {
        method: 'PUT',
        headers: H,
        body: JSON.stringify({ ubos: [{ fullName: 'Bilal Ahmed', ownershipPct: 100, nationality: 'PK', isDirector: true }] }),
      });
      // The OCR simulator turns away a share of uploads on purpose; upload again until it reads one.
      for (const docType of ['incorporation', 'ubo_declaration', 'director_id']) {
        let ok = false;
        for (let attempt = 0; attempt < 12 && !ok; attempt++) {
          const kyb = await must(`${GW}/merchants/${id}/kyb/documents`, {
            method: 'POST',
            headers: H,
            body: JSON.stringify({ docType, storageKey: `kyb/seed-${docType}-${attempt}-${Math.random().toString(36).slice(2)}.pdf` }),
          });
          ok = (kyb.documents ?? []).some((d) => d.docType === docType && d.qualityOk);
        }
        if (!ok) return [...lines, `! the ${docType} document never passed the quality check — run the seed again`];
      }
      await must(`${GW}/merchants/${id}/kyb/submit`, { method: 'POST', headers: H, body: '{}' });
    }
    const queue = await must(`${GW}/admin/kyc/queue`, { headers: reviewer.H });
    const kase = (queue.data ?? []).find((c) => c.subjectName === SHOP.legalName);
    if (kase) {
      await must(`${GW}/admin/kyc/cases/${kase.id}/decision`, {
        method: 'POST',
        headers: reviewer.H,
        body: JSON.stringify({ decision: 'approve', reason: 'Seed: documents match the declared business' }),
      });
    }
    for (let i = 0; i < 60 && !now.liveEnabled; i++) {
      await sleep(500);
      now = await must(`${GW}/merchants/${id}`, { headers: H });
    }
    lines.push(now.liveEnabled ? `+ verified by @${SHOP.reviewer} — live mode on` : '! verification did not complete; the business stays in test mode');
  } else {
    lines.push('= verified — live mode on');
  }

  await must(`${GW}/merchants/${id}/checkout-settings`, {
    method: 'PUT',
    headers: H,
    body: JSON.stringify({
      accentColor: '#8B5E3C',
      defaultMethods: ['wallet', 'card'],
      customMessage: 'Freshly roasted in Lahore. Thank you for buying local.',
    }),
  });
  lines.push('= checkout branding');

  const modes = now.liveEnabled ? ['test', 'live'] : ['test'];
  for (const mode of modes) {
    const plans = await must(`${GW}/merchants/${id}/plans?mode=${mode}&limit=50`, { headers: H });
    let made = 0;
    for (const p of SHOP_PLANS) {
      if ((plans.data ?? []).some((x) => x.name === p.name)) continue;
      await must(`${GW}/merchants/${id}/plans?mode=${mode}`, { method: 'POST', headers: H, body: JSON.stringify({ ...p, asset: 'USD' }) });
      made++;
    }
    lines.push(`${made ? '+' : '='} ${SHOP_PLANS.length} plans in ${mode} mode${made ? ` (${made} new)` : ''}`);

    const links = await must(`${GW}/merchants/${id}/links?mode=${mode}&limit=50`, { headers: H });
    for (const l of SHOP_LINKS) {
      const have = (links.data ?? []).find((x) => x.title === l.title);
      const link =
        have ??
        (await must(`${GW}/merchants/${id}/links?mode=${mode}`, {
          method: 'POST',
          headers: H,
          body: JSON.stringify({ ...l, asset: 'USD', allowedMethods: ['wallet', 'card'] }),
        }));
      lines.push(`${have ? '=' : '+'} ${l.title} (${mode}) ${link.url ?? ''}`);
    }
  }
  return lines;
}

/**
 * The agent network Phase 7 adds (M07), so the agent portal `/a`, the phone's
 * agent app and the console's agent pages (admin #50–51) show a real counter on
 * a fresh stack — `docs/fyp1-plan.md`: "everything Phase 7 adds is seeded".
 *
 * **Raza General Store**, run by @usman as a super-agent, and **Malik Mobile &
 * Easyload**, run by @sana as his sub-agent (he invites her). Both apply the way
 * a real shopkeeper does — details, three papers, the agreement — and @ayesha
 * decides, never the applicant. @usman tops up float from his own wallet behind
 * a step-up (S33), passes some to @sana (S34), and serves one cash-in for
 * @ayesha (S31), so the day, the transactions, the commission and the
 * customer's activity each have a line.
 *
 * The rewards side needs no seed: migration 0003 creates the BILLS10 cashback
 * campaign, referrals, the missions and the WELCOME100 promo code.
 *
 * Every step looks before it acts, so a second run changes nothing.
 */
const AGENT_NETWORK = {
  reviewer: 'ayesha',
  customer: 'ayesha',
  superAgent: { tag: 'usman', businessName: 'Raza General Store', shopAddress: 'Shop 12, Anarkali Bazaar', city: 'Lahore', phone: '0300 1234570', requestedKind: 'super_agent' },
  subAgent: { tag: 'sana', businessName: 'Malik Mobile & Easyload', shopAddress: 'Shop 3, Liberty Market', city: 'Lahore', phone: '0300 1234569' },
  floatTopUp: '20000',
  floatToSub: '5000',
  cashIn: '2000',
};
const PAPER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(1)]);
const rupees = (v) => Number(v ?? 0);

async function agentOf(H) {
  return (await must(`${GW}/agents/me`, { headers: H })).agent;
}

async function applyAsAgent(person, details) {
  const { tag: _tag, ...body } = details;
  await must(`${GW}/agents/onboard`, { method: 'POST', headers: person.H, body: JSON.stringify(body) });
  for (const kind of ['cnic_front', 'cnic_back', 'shop_photo']) {
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', new Blob([PAPER], { type: 'image/png' }), `${kind}.png`);
    const res = await fetch(`${GW}/agents/onboard/documents`, { method: 'POST', headers: person.H, body: form });
    if (res.status >= 400) throw new Error(`agent paper ${kind} -> ${res.status} ${await res.text()}`);
  }
  return must(`${GW}/agents/onboard/submit`, { method: 'POST', headers: person.H, body: JSON.stringify({ agreementAccepted: true }) });
}

const decideAgent = (reviewer, id, kind) =>
  must(`${GW}/admin/agents/${id}/decide`, {
    method: 'POST',
    headers: reviewer.H,
    body: JSON.stringify({ decision: 'approve', kind, note: 'Seed: papers match the shop' }),
  });

async function pkrAvailable(H) {
  const w = await must(`${GW}/wallets`, { headers: H });
  return rupees((w.data ?? []).find((x) => x.asset === 'PKR')?.available);
}

async function seedAgents(byTag) {
  const lines = [];
  const N = AGENT_NETWORK;
  const boss = byTag.get(N.superAgent.tag);
  const sub = byTag.get(N.subAgent.tag);
  const reviewer = byTag.get(N.reviewer);
  const customer = byTag.get(N.customer);
  if (!boss || !sub || !reviewer || !customer) return ['! the agents, the reviewer or the customer is not in the cast'];

  // --- The super-agent ---
  let a = await agentOf(boss.H);
  if (!a || a.status === 'draft') a = await applyAsAgent(boss, N.superAgent);
  if (a.status === 'pending') a = await decideAgent(reviewer, a.id, 'super_agent');
  if (a.status !== 'approved') return [`! ${N.superAgent.businessName} is ${a.status}; the seed only builds on an approved agent`];
  lines.push(`= ${N.superAgent.businessName} (@${boss.tag}) — ${a.kind === 'super_agent' ? 'super-agent' : 'agent'} ${a.agentCode}, approved by @${reviewer.tag}`);

  // --- Float from the owner's own wallet (S33) ---
  if (rupees(a.balances?.float) < 10_000) {
    if ((await pkrAvailable(boss.H)) < rupees(N.floatTopUp)) {
      const quote = await must(`${GW}/fx/quote`, { method: 'POST', headers: boss.H, body: JSON.stringify({ fromAsset: 'USD', toAsset: 'PKR', amount: '150' }) });
      await must(`${GW}/fx/convert`, { method: 'POST', headers: { ...boss.H, 'idempotency-key': key('fx') }, body: JSON.stringify({ quoteId: quote.id }) });
    }
    const stepped = await stepUp(boss.H);
    const top = await must(`${GW}/agents/float/topup`, {
      method: 'POST',
      headers: { ...stepped, 'idempotency-key': key('float') },
      body: JSON.stringify({ amount: N.floatTopUp }),
    });
    lines.push(`+ float Rs ${N.floatTopUp} from @${boss.tag}'s wallet (${top.status})`);
    a = await agentOf(boss.H);
  } else {
    lines.push(`= float Rs ${a.balances.float}`);
  }

  // --- The sub-agent, invited into the network ---
  let s = await agentOf(sub.H);
  if (!s) {
    await must(`${GW}/agents/network/invite`, { method: 'POST', headers: boss.H, body: JSON.stringify({ handle: `@${sub.tag}` }) });
    lines.push(`+ @${boss.tag} invites @${sub.tag} into the network`);
    s = await agentOf(sub.H);
  }
  if (s.status === 'invited' || s.status === 'draft') s = await applyAsAgent(sub, N.subAgent);
  if (s.status === 'pending') s = await decideAgent(reviewer, s.id, 'agent');
  if (s.status !== 'approved') {
    lines.push(`! ${N.subAgent.businessName} is ${s.status}`);
  } else {
    const under = s.parent?.id === a.id ? ` under ${N.superAgent.businessName}` : '';
    lines.push(`= ${N.subAgent.businessName} (@${sub.tag}) — agent ${s.agentCode}${under}`);
    if (under && rupees(s.balances?.float) === 0 && rupees(a.balances?.float) >= rupees(N.floatToSub)) {
      const stepped = await stepUp(boss.H);
      await must(`${GW}/agents/network/${s.id}/float`, {
        method: 'POST',
        headers: { ...stepped, 'idempotency-key': key('float-sub') },
        body: JSON.stringify({ amount: N.floatToSub, direction: 'distribute' }),
      });
      lines.push(`+ Rs ${N.floatToSub} float passed down to @${sub.tag} (S34)`);
    }
  }

  // --- One cash-in at the counter (S31) ---
  const served = await must(`${GW}/agents/transactions?kind=cash_in&status=posted&limit=1`, { headers: boss.H });
  if ((served.data ?? []).length) {
    lines.push('= a cash-in already served at the counter');
    return lines;
  }
  const since = Date.now() - 2_000;
  const started = await must(`${GW}/agents/cashin`, {
    method: 'POST',
    headers: { ...boss.H, 'idempotency-key': key('cashin') },
    body: JSON.stringify({ customer: `@${customer.tag}`, amount: N.cashIn }),
  });
  let code = null;
  for (let i = 0; i < 40 && !code; i++) {
    const inbox = await must(`${GW}/notifications?limit=10`, { headers: customer.H });
    for (const n of inbox.data ?? []) {
      const m = /\b(\d{6})\b/.exec(`${n.title ?? ''} ${n.body ?? ''}`);
      if (m && Date.parse(n.createdAt) >= since) {
        code = m[1];
        break;
      }
    }
    if (!code) await sleep(500);
  }
  if (!code) {
    await req(`${GW}/agents/cash/${started.id}/cancel`, { method: 'POST', headers: boss.H, body: '{}' });
    return [...lines, `! @${customer.tag}'s code never arrived; the cash-in was cancelled — run the seed again`];
  }
  const done = await must(`${GW}/agents/cash/${started.id}/confirm`, {
    method: 'POST',
    headers: { ...boss.H, 'idempotency-key': key('confirm') },
    body: JSON.stringify({ code }),
  });
  lines.push(`+ Rs ${N.cashIn} cash-in for @${customer.tag} at ${N.superAgent.businessName} (${done.status}, commission Rs ${done.commission ?? '?'})`);
  return lines;
}

async function seedCards(people) {
  const lines = [];
  const key = () => `seed-card-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const art = ['aurora', 'ocean', 'sunset', 'forest'];

  for (const [i, person] of people.entries()) {
    const existing = await must(`${GW}/cards`, { headers: person.H });
    if ((existing.data ?? []).length) {
      lines.push(`= @${person.tag.padEnd(7)} already has ${existing.data.length} card(s)`);
      continue;
    }

    const card = await must(`${GW}/cards`, {
      method: 'POST',
      headers: person.H,
      body: JSON.stringify({ type: 'virtual', asset: 'USD', artKey: art[i % art.length], label: 'Everyday' }),
    });
    let note = `virtual •••• ${card.last4}`;

    if (person.tag === 'ayesha') {
      const single = await must(`${GW}/cards`, {
        method: 'POST',
        headers: person.H,
        body: JSON.stringify({
          type: 'disposable',
          asset: 'USD',
          artKey: 'graphite',
          label: 'Streamly trial',
          merchantLock: 'mrc-streamly',
        }),
      });
      note += `, single-use •••• ${single.last4}`;

      // A contactless purchase at the grocer: card-present, so no 3-D Secure,
      // and domestic, so the default controls allow it.
      const auth = await req(`${GW}/card-network/authorize`, {
        method: 'POST',
        headers: { ...person.H, 'idempotency-key': key() },
        body: JSON.stringify({
          token: card.networkToken,
          merchantId: 'mrc-daily-grocer',
          amount: '12.40',
          asset: 'USD',
          channel: 'contactless',
        }),
      });
      if (auth.status < 400 && auth.body?.authorizationId) {
        const cap = await req(`${GW}/card-network/capture`, {
          method: 'POST',
          headers: { ...person.H, 'idempotency-key': key() },
          body: JSON.stringify({ authorizationId: auth.body.authorizationId }),
        });
        note += cap.status < 400 ? ', one settled purchase' : `, purchase not captured (${cap.status})`;
      } else {
        note += `, purchase declined (${auth.status} ${auth.body?.error?.message ?? ''})`;
      }
    }

    lines.push(`+ @${person.tag.padEnd(7)} ${note}`);
  }
  return lines;
}

(async () => {
  console.log('\nFinFusion — seeding demo users, @tags, IBANs and contacts\n');

  const people = [];
  for (const member of CAST) {
    const email = `${member.tag}@finfusion.local`;
    const { token, fresh } = await account(email);
    const H = { authorization: `Bearer ${token}` };

    if (fresh) {
      await approve(H);
      const funded = await waitForFunding(H);
      if (!funded) console.log(`  ! ${member.tag}: demo funding did not arrive in time`);
    }

    // Claiming a tag is idempotent for its owner; ignore a clash from a
    // previous partial run rather than aborting the whole seed.
    await req(`${GW}/profile/tag`, {
      method: 'PUT',
      headers: H,
      body: JSON.stringify({ tag: member.tag }),
    });

    /**
     * Give the account a real name.
     *
     * Without this the cast has @tags and no display names, so every feed row,
     * receipt and confirmation falls back to "@bilal". That fallback is correct
     * — it is deliberately preferred over "a FinFusion user" — but it made the
     * whole app look half-finished, and it hid the case worth demonstrating:
     * that the *sender* and the *recipient* are named separately.
     *
     * `GET /profile` ensures a default profile exists, which is also what makes
     * this safe to run against an account seeded before this step existed.
     */
    const { data: myProfiles } = await must(`${GW}/profile`, { headers: H });
    const mine = myProfiles.find((p) => p.isDefault) ?? myProfiles[0];
    if (mine && mine.displayName !== member.name) {
      await must(`${GW}/profile/${mine.id}`, {
        method: 'PATCH',
        headers: H,
        body: JSON.stringify({ displayName: member.name, country: 'PK', primaryCurrency: 'USD' }),
      });
    }

    // Issuing is lazy — asking for it is what creates it (M03 §5: seed IBANs).
    const iban = await must(`${GW}/transfers/bank/my-iban`, { headers: H });

    people.push({ ...member, email, H, iban: iban.iban });
    console.log(`  ${fresh ? '+' : '='} @${member.tag.padEnd(7)} ${email.padEnd(28)} ${iban.iban}`);
  }

  const byTag = new Map(people.map((p) => [p.tag, p]));

  console.log('\n  Address books:');
  for (const person of people) {
    await seedContacts(person, person.H, byTag);
    const after = await must(`${GW}/contacts`, { headers: person.H });
    const stars = (after.data ?? []).filter((c) => c.favorite).length;
    console.log(`    @${person.tag.padEnd(7)} ${after.data.length} contacts, ${stars} starred`);
  }

  // Cards before movement: issuing a card costs nothing, while the movement
  // step spends from wallets the live walks may have drained — and a seed that
  // stops there should still leave every account with a card.
  if (process.env.SEED_CARDS !== '0') {
    console.log('\n  Cards:');
    for (const line of await seedCards(people)) console.log(`    ${line}`);
  }

  // A business costs nothing to set up either, so it goes before movement too.
  if (process.env.SEED_MERCHANT !== '0') {
    console.log('\n  Demo business (M06):');
    for (const line of await seedMerchant(byTag)) console.log(`    ${line}`);
  }

  if (process.env.SEED_AGENTS !== '0') {
    console.log('\n  Agent network (M07):');
    for (const line of await seedAgents(byTag)) console.log(`    ${line}`);
  }

  if (process.env.SEED_MOVEMENT !== '0') {
    console.log('\n  Money movement:');
    for (const line of await seedMovement(people, byTag)) console.log(`    ${line}`);
  }

  console.log(`\n  Password for every seeded account: ${PASSWORD}`);
  console.log('  Sign in at http://localhost:3000\n');
})().catch((e) => {
  // A refused connection is the overwhelmingly common failure and deserves the
  // instruction rather than the stack trace. There is deliberately no health
  // probe up front: the obvious one hits `/hello`, which the restart script
  // does not start, so the seed would refuse to run against a perfectly good
  // stack.
  const refused = /fetch failed|ECONNREFUSED/i.test(e.message);
  console.error(
    refused
      ? `\nseed failed: nothing is listening on ${GW}\n` +
          '  Start the stack first:  powershell -File scripts\\restart-all.ps1\n'
      : `\nseed failed: ${e.message}\n`,
  );
  process.exit(1);
});
