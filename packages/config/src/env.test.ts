import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { baseEnvSchema, defineEnv, decodePem } from './env.js';

describe('config/env', () => {
  it('applies defaults', () => {
    const env = defineEnv(baseEnvSchema, {});
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.DEMO_MODE).toBe(true);
    expect(env.JWT_ACCESS_TTL).toBe(900);
  });

  it('coerces DEMO_MODE string to boolean', () => {
    expect(defineEnv(baseEnvSchema, { DEMO_MODE: 'false' }).DEMO_MODE).toBe(false);
  });

  it('throws a readable error on invalid values', () => {
    expect(() => defineEnv(baseEnvSchema, { DATABASE_URL: 'not-a-url' })).toThrow(
      /Invalid environment configuration/,
    );
  });

  it('supports service extension of the base schema', () => {
    const schema = baseEnvSchema.extend({ CUSTOM_KEY: z.string() });
    const env = defineEnv(schema, { CUSTOM_KEY: 'hello' });
    expect(env.CUSTOM_KEY).toBe('hello');
  });

  it('round-trips base64 PEM', () => {
    const pem = '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----';
    const b64 = Buffer.from(pem, 'utf8').toString('base64');
    expect(decodePem(b64)).toBe(pem);
  });
});
