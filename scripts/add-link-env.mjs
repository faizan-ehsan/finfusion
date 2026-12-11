/**
 * One-shot: append the payment-link settings to `.env` and `.env.example`.
 *
 * The real secret is generated here rather than written into the repo, so the
 * example file never contains a working key.
 *   node scripts/add-link-env.mjs
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const block = (secret) => `
# --- Payment links (Phase 3 / M03) ---
# HMAC key for link tokens. No default anywhere in the code on purpose: a shared
# fallback would make every deployment that forgot to set one forgeable, and the
# symptom - links that work - looks exactly like success.
LINK_TOKEN_SECRET=${secret}
PUBLIC_WEB_URL=http://localhost:3000
LINK_DEFAULT_EXPIRY_DAYS=30
# Guest checkout is the one path where value enters without a debit from an
# existing account (S9 sources it from the GUEST clearing account, which nothing
# settles in the sandbox). Uncapped, that is a URL a stranger can mint with.
LINK_GUEST_MAX_AMOUNT=500
LINK_GUEST_MAX_PER_HOUR=20
`;

for (const [file, secret] of [
  ['.env', randomBytes(32).toString('base64url')],
  ['.env.example', 'change-me-to-a-long-random-string'],
]) {
  if (readFileSync(file, 'utf8').includes('LINK_TOKEN_SECRET')) {
    console.log(`${file}: already present, skipped`);
    continue;
  }
  appendFileSync(file, block(secret));
  console.log(`${file}: added`);
}
