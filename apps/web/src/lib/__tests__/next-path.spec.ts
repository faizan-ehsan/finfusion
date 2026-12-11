import { describe, expect, it } from 'vitest';
import { safeNextPath } from '../next-path';

describe('safeNextPath — returning after sign-in without an open redirect', () => {
  it.each([
    ['/checkout/11111111-1111-4111-8111-111111111111', '/checkout/11111111-1111-4111-8111-111111111111'],
    ['%2Fcheckout%2Fabc%3Fx%3D1', '/checkout/abc?x=1'],
    ['/cards#wallet', '/cards#wallet'],
  ])('keeps a path on this site: %s', (raw, out) => {
    expect(safeNextPath(raw)).toBe(out);
  });

  it.each([
    ['https://evil.example/login'],
    ['//evil.example'],
    ['/\\evil.example'],
    ['%2F%2Fevil.example'],
    ['javascript:alert(1)'],
    ['checkout/abc'],
    ['/ok\nSet-Cookie:x=1'],
    ['%E0%A4%A'],
  ])('refuses anything that could leave the site: %s', (raw) => {
    expect(safeNextPath(raw)).toBe('/home');
  });

  it('falls back when there is nothing to return to', () => {
    expect(safeNextPath(null)).toBe('/home');
    expect(safeNextPath('', '/start')).toBe('/start');
  });
});
