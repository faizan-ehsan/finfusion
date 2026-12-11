/**
 * Loads the repo `.env` before any module reads configuration (the services
 * validate their environment at import time), then points the suite at its own
 * database and keeps the background jobs and outbound email off.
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
process.env.AUTH_JOBS_ENABLED = 'false';
process.env.OTP_EMAIL_ENABLED = 'false';
process.env.LOG_LEVEL ??= 'silent';

// A suite is never production, whatever the shell exported: identity-kyc refuses
// to start in production with its dev defaults, and a tool that launches the run
// with NODE_ENV=production (Desktop Commander does) would fail it for the wrong reason.
process.env.NODE_ENV = 'test';
