/**
 * Loads the repo `.env` before any module reads configuration.
 *
 * The services validate their environment at import time (`loadMoneyEnv()` runs
 * in a field initializer), so this has to happen in vitest's `setupFiles`, not
 * inside a test.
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
