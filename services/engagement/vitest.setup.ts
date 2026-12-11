/**
 * Loads the repo `.env` before any module reads configuration — the services
 * validate their environment at import time, so this must run in vitest's
 * `setupFiles`. Copied from merchant, which copied it from card-issuing and payments, which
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
