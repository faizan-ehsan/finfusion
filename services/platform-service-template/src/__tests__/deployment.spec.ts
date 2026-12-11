import { describe, expect, it } from 'vitest';
import { assertDeployable, DEV_INTERNAL_API_KEY, platformDeploymentProblems } from '../deployment.js';

describe('platformDeploymentProblems', () => {
  it('leaves development and test alone, whatever the key', () => {
    for (const NODE_ENV of ['development', 'test', undefined]) {
      expect(platformDeploymentProblems({ NODE_ENV })).toEqual([]);
      expect(platformDeploymentProblems({ NODE_ENV, INTERNAL_API_KEY: DEV_INTERNAL_API_KEY })).toEqual([]);
    }
  });

  it.each(['production', 'staging'])('refuses an unset key in %s', (NODE_ENV) => {
    expect(platformDeploymentProblems({ NODE_ENV })).toEqual([
      expect.stringContaining('INTERNAL_API_KEY is not set'),
    ]);
  });

  it.each(['production', 'staging'])('refuses the development key in %s', (NODE_ENV) => {
    expect(platformDeploymentProblems({ NODE_ENV, INTERNAL_API_KEY: DEV_INTERNAL_API_KEY })).toEqual([
      'INTERNAL_API_KEY is the development default',
    ]);
  });

  it('accepts a real key in production', () => {
    expect(platformDeploymentProblems({ NODE_ENV: 'production', INTERNAL_API_KEY: 'k'.repeat(32) })).toEqual([]);
  });
});

describe('assertDeployable', () => {
  it('throws naming the service, the environment and every problem', () => {
    expect(() => assertDeployable('money', { NODE_ENV: 'production', INTERNAL_API_KEY: DEV_INTERNAL_API_KEY })).toThrow(
      /Refusing to start the money service in production:\n {2}- INTERNAL_API_KEY is the development default/,
    );
  });

  it('returns quietly when there is nothing to refuse', () => {
    expect(() => assertDeployable('money', { NODE_ENV: 'development' })).not.toThrow();
  });
});
