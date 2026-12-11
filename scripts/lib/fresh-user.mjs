/**
 * A brand-new, KYC-approved, demo-funded account — for any live walk that
 * spends money.
 *
 * ## Why this exists
 *
 * Four walks — top-ups, remittance, payouts, savings — drove the shared seed
 * cast (`bilal@`, `ayesha@`, `sana@`). Those accounts are funded **once**, on
 * KYC approval, and there is no top-up: `seed.js` funds only accounts it
 * *creates*, so re-running it against an existing `bilal@` reports success and
 * changes nothing.
 *
 * So the balance is a shared, monotonically-decreasing resource, and a long
 * session drains it. On the P5.10 battery it reached **6.14 USD** and four
 * walks failed at once. None of them said "no money":
 *
 * - remittance: 23 failures about delivery states and partner references
 * - top-ups: four failures and then a *crash* —
 *   `Cannot read properties of undefined (reading 'toLowerCase')` — on its own
 *   empty response
 * - payouts: "the money really moved — bilal +4.000000000000001"
 *
 * A gate whose result depends on how much money the previous gate left behind
 * is not a gate. `verify-activity.js` never had this problem because it signs
 * up its own users; this module is that code, lifted out so the other four can
 * stop sharing.
 *
 * ## Why a module and not four copies
 *
 * The KYC walk is ~40 lines with two probabilistic retry loops and a funding
 * wait, and it is the kind of code that drifts silently once duplicated: one
 * copy gets the retry bound raised, another gets a better error message, and
 * three years later nobody knows which is right. One implementation, four
 * consumers.
 */

import { gatewayApi } from '../ports.mjs';

const GW = gatewayApi();

/**
 * The sandbox password.
 *
 * Read from the environment first so a machine with a different seed does not
 * have to edit source. The fallback is the documented dev default and is in
 * `.env.example` already — it is a fixture, not a secret.
 */
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(path, opts = {}) {
  const res = await fetch(`${GW}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
  });
  let body = null;
  try {
    const text = await res.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function must(path, opts = {}) {
  const r = await req(path, opts);
  if (r.status >= 400) {
    throw new Error(`${opts.method ?? 'GET'} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  return r.body;
}

/**
 * Signs up, passes KYC to tier 1, and waits for demo funding to land.
 *
 * @param {object}  [options]
 * @param {string}  [options.prefix]  email prefix, so a failure names the walk
 * @param {string}  [options.tag]     @handle to claim; omitted means none
 * @param {number}  [options.minUsd]  refuse to return until USD is at least this
 * @returns {Promise<{ email, userId, handle, H, headers }>}
 */
export async function freshUser({ prefix = 'walk', tag, minUsd = 0 } = {}) {
  const email = `${prefix}${Date.now()}${Math.floor(Math.random() * 1e6)}@finfusion.local`;
  const signup = await must('/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const H = { authorization: `Bearer ${signup.tokens.accessToken}` };

  /*
   * Three things in this flow are probabilistic, and all three are retried by
   * making a *new case* rather than by hoping.
   *
   * 1. **Document quality.** The simulator fails a proportion of uploads so the
   *    re-upload path is exercised.
   * 2. **Liveness.** Same.
   * 3. **Sanctions screening.** `submit()` scores the case and routes a hit to
   *    `in_review`, where it waits for a human. Auto-approval only happens for a
   *    low-risk tier-1 case with no hit.
   *
   * The third one is why this is an outer loop. The first version retried only
   * quality and liveness, and the P5.10 battery caught it on the third account
   * of a parallel batch:
   *
   *     demo funding never arrived … KYC case … is 'in_review'; wallets: none
   *
   * Two facts make retrying *by opening a new case* both necessary and
   * sufficient, and both were checked rather than assumed:
   *
   * - **Necessary.** `addDocument` refuses anything that is not `draft` or
   *   `more_info`, so a flagged case cannot be re-screened in place. There is no
   *   self-service route out of `in_review`; it waits for an operator.
   * - **Sufficient.** The hit is `seed('sanctions:' + documentNumber) % 50`,
   *   where the number is OCR-extracted from the storage key — which is random
   *   per upload. And `startCase` hands back an existing case only when it is
   *   still `draft`, so a case sitting in review does not get returned instead
   *   of a new one. A new case is therefore a new draw at ~2%, not the same
   *   answer a second time.
   *
   * Abandoning a flagged case is the right response for a walk that needs a
   * funded account rather than a compliance scenario. A walk that wants to
   * *test* review drives the operator decision instead; `verify-remittance.mjs`
   * does exactly that.
   *
   * Bounded, not `while (true)`: at 2% per draw, eight attempts fail once in
   * 4×10^13 runs, so a loop that exhausts itself is reporting a broken
   * simulator, not bad luck — and it says so rather than hanging.
   */
  let kycCase = null;
  for (let attempt = 0; attempt < 8 && !kycCase; attempt++) {
    const candidate = await must('/kyc/cases', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ targetTier: 'tier1', type: 'personal' }),
    });

    let quality = false;
    for (let d = 0; d < 10 && !quality; d++) {
      const doc = await must(`/kyc/cases/${candidate.id}/documents`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
          docType: 'cnic_or_passport',
          storageKey: `n-${attempt}-${d}-${Math.random()}`,
        }),
      });
      quality = doc.qualityOk === true;
    }
    if (!quality) continue;

    let live = false;
    for (let i = 0; i < 10 && !live; i++) {
      const l = await must(`/kyc/cases/${candidate.id}/liveness`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({ selfieKey: `s-${attempt}-${i}-${Math.random()}` }),
      });
      live = l.passed === true;
    }
    if (!live) continue;

    const submitted = await must(`/kyc/cases/${candidate.id}/submit`, {
      method: 'POST',
      headers: H,
      body: '{}',
    });

    // `submit` returns the case view, already decided when it auto-approved.
    const status = submitted?.status ?? submitted?.data?.status;
    if (status === 'approved') kycCase = candidate;
  }

  if (!kycCase) {
    throw new Error(
      `KYC never reached 'approved' for ${email} in 8 attempts. Each attempt uploads a ` +
        'document until quality passes, passes liveness, and submits — so this is either ' +
        'the screening simulator flagging everything, or AUTO_APPROVE_TIER1 turned off in .env.',
    );
  }

  /*
   * Funding is asynchronous: KYC approval → outbox → relay → money. 45 seconds
   * is generous on an idle machine and has been exceeded once, during a Docker
   * image pull competing with Postgres for the same disk.
   */
  let usd = null;
  let lastWallets = [];
  for (let i = 0; i < 90 && !usd; i++) {
    await sleep(500);
    const w = await must('/wallets', { headers: H });
    lastWallets = w.data ?? [];
    const candidate = lastWallets.find((x) => x.asset === 'USD');
    if (candidate && Number(candidate.available) > minUsd) usd = candidate;
  }

  if (!usd) {
    /*
     * The failure names which of three systems is at fault, rather than the
     * symptom. "Demo funding never arrived" is true of all three and useful for
     * none.
     */
    const kyc = await req(`/kyc/cases/${kycCase.id}`, { headers: H });
    const state = kyc.status < 400 ? (kyc.body?.data?.status ?? kyc.body?.status) : `HTTP ${kyc.status}`;
    const wallets = lastWallets.length
      ? lastWallets.map((x) => `${x.asset}=${x.available}`).join(', ')
      : 'none';
    throw new Error(
      `demo funding never arrived for ${email} after 45s (needed > ${minUsd} USD). ` +
        `KYC case ${kycCase.id} is '${state}'; wallets: ${wallets}. ` +
        'An approved case with an empty USD wallet is the funding job; a case still ' +
        "'pending' is the KYC worker; no wallets at all is the money service.",
    );
  }

  if (tag) {
    await must('/profile/tag', { method: 'PUT', headers: H, body: JSON.stringify({ tag }) });
  }

  /*
   * A fresh login, so the returned token carries the tier the KYC approval
   * granted.
   *
   * The signup token was minted before approval and still claims tier 0. Every
   * outbound limit is judged against the token's tier, so a walk using the
   * original token gets tier-0 caps on a tier-1 account — which surfaces as a
   * limit refusal on a perfectly funded wallet. P4.7 lost a debugging pass to
   * exactly this on the payout worker.
   */
  const fresh = await must('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password: PASSWORD }),
  });

  const headers = { authorization: `Bearer ${fresh.accessToken}` };
  return { email, userId: signup.userId, handle: tag ? `@${tag}` : null, H: headers, headers };
}

/**
 * Exchanges a session for a step-up token.
 *
 * Retried on 429 rather than failed: the step-up limiter is per account, and the
 * aggregate battery drives several walks in a row. A walk that dies on its own
 * predecessor's rate limit reports a product failure that is not one.
 */
export async function stepUp(user) {
  const challenge = await must('/auth/step-up', { headers: user.H });
  const body = JSON.stringify(
    challenge.method === 'password' ? { password: PASSWORD } : { totp: '000000' },
  );

  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await req('/auth/step-up', { method: 'POST', headers: user.H, body });
    if (r.status < 400) return { authorization: `Bearer ${r.body.accessToken}` };
    if (r.status !== 429) throw new Error(`step-up failed: ${r.status} ${JSON.stringify(r.body)}`);
    await sleep(12_000);
  }
  throw new Error('step-up still throttled after six attempts');
}

/** A unique tag, since @handles are claimed once and these users are disposable. */
export function uniqueTag(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`.slice(0, 20);
}

export { PASSWORD, GW };
