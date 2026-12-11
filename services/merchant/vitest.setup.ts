/**
 * Loads the repo `.env` before any module reads configuration — the services
 * validate their environment at import time, so this must run in vitest's
 * `setupFiles`. Copied from card-issuing, which copied it from payments, which
 * found out the hard way (`password authentication failed for user "finfusion"`).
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
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

process.env.DATABASE_URL ??= 'postgres://finfusion:finfusion@localhost:5433/finfusion';

/**
 * The key-vault key for API-key secrets (P6.2), if the environment has none:
 * 32 bytes of 0x09, in hex. Obviously synthetic, so nobody mistakes it for a
 * secret — the same convention as card-issuing's vault fixture.
 */
process.env.MERCHANT_SECRET_KEY ??= Buffer.alloc(32, 9).toString('hex');
