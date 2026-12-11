/**
 * Loads the repo `.env` before any module reads configuration.
 *
 * The services validate their environment at import time (`loadCardEnv()` runs
 * in a field initializer), so this has to happen in vitest's `setupFiles`, not
 * inside a test.
 *
 * The card service shipped without this file, and the symptom was a good one:
 * the first integration run failed with `password authentication failed for
 * user "finfusion"` — the harness's own fallback credentials, used because
 * nothing had loaded the real ones. Copied from the payments service, which
 * solved this three phases ago.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const envFile = join(repoRoot, '.env');

if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    // Never clobber a value the caller set deliberately (e.g. in CI).
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

// Integration tests talk to the dev Postgres on 5433 unless told otherwise.
process.env.DATABASE_URL ??= 'postgres://finfusion:finfusion@localhost:5433/finfusion';

/**
 * A vault key for the tests, if the environment has not supplied one.
 *
 * **64 hex characters**, which is what `cardEnvSchema` requires — the first
 * version of this line wrote base64 and the suite failed with
 * `CARD_VAULT_KEY must be 64 hex characters (32 bytes) for AES-256`. Thirty-two
 * bytes either way; the encoding is the contract, and the schema says so
 * precisely because a key of the wrong shape must not reach AES.
 *
 * A fixed, obviously-synthetic value: every byte is 0x07. It is a test fixture
 * and reads as one, rather than as a secret somebody might mistake for real.
 */
process.env.CARD_VAULT_KEY ??= Buffer.alloc(32, 7).toString('hex');
