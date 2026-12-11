import { describe, expect, it } from 'vitest';
import { deploymentProblems, merchantEnvSchema, DEV_MERCHANT_SECRET_KEY } from '../config/env.js';
import { internalKeyMatches } from '../crypto/secrets.js';

/**
 * The Phase 6 threat model's two configuration findings
 * (`docs/threat-model/m06-merchant.md`): development defaults that are unsafe
 * anywhere else must stop a deployment from starting, and the internal key is
 * compared in constant time.
 */
const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/finfusion', JWT_PUBLIC_KEY: 'x' };
const env = (over: Record<string, string>) => merchantEnvSchema.parse({ ...base, ...over });

const safe = {
  INTERNAL_API_KEY: 'a-real-internal-key-from-the-vault',
  MERCHANT_SECRET_KEY: 'ab'.repeat(32),
  S3_SECRET_KEY: 'a-real-s3-secret',
  MERCHANT_WEBHOOKS_ALLOW_LOCAL: 'false',
  PLATFORM_REVIEWER_IDS: '7f9c2b1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
  MERCHANT_SANDBOX_DAY_SECONDS: '86400',
};

describe('deploymentProblems', () => {
  it('asks nothing of development or test — the defaults are for a laptop', () => {
    expect(deploymentProblems(env({}))).toEqual([]);
    expect(deploymentProblems(env({ NODE_ENV: 'test' }))).toEqual([]);
  });

  it('refuses every development default in production, naming each one', () => {
    const problems = deploymentProblems(env({ NODE_ENV: 'production' }));
    expect(problems).toHaveLength(6);
    for (const name of [
      'INTERNAL_API_KEY',
      'MERCHANT_SECRET_KEY',
      'S3_SECRET_KEY',
      'MERCHANT_WEBHOOKS_ALLOW_LOCAL',
      'PLATFORM_REVIEWER_IDS',
      'MERCHANT_SANDBOX_DAY_SECONDS',
    ]) {
      expect(problems.some((p) => p.startsWith(name)), name).toBe(true);
    }
  });

  it('passes a production environment that sets them all', () => {
    expect(deploymentProblems(env({ NODE_ENV: 'production', ...safe }))).toEqual([]);
  });

  it('holds staging to the same rules, except that its day may stay short', () => {
    expect(deploymentProblems(env({ NODE_ENV: 'staging', ...safe, MERCHANT_SANDBOX_DAY_SECONDS: '60' }))).toEqual([]);
    expect(deploymentProblems(env({ NODE_ENV: 'staging', ...safe, PLATFORM_REVIEWER_IDS: '' }))).toEqual([
      'PLATFORM_REVIEWER_IDS is empty, which would let any signed-in account decide disputes',
    ]);
  });

  it('recognises the repository key whatever its case', () => {
    const problems = deploymentProblems(env({ NODE_ENV: 'production', ...safe, MERCHANT_SECRET_KEY: DEV_MERCHANT_SECRET_KEY.toUpperCase() }));
    expect(problems).toEqual(['MERCHANT_SECRET_KEY is the development key from the repository']);
  });
});

describe('internalKeyMatches', () => {
  it('accepts the configured key and nothing else', () => {
    expect(internalKeyMatches('dev-internal-key', 'dev-internal-key')).toBe(true);
    expect(internalKeyMatches('dev-internal-kez', 'dev-internal-key')).toBe(false);
    expect(internalKeyMatches('dev-internal-key-and-more', 'dev-internal-key')).toBe(false);
    expect(internalKeyMatches('', 'dev-internal-key')).toBe(false);
    expect(internalKeyMatches(undefined, 'dev-internal-key')).toBe(false);
  });
});
