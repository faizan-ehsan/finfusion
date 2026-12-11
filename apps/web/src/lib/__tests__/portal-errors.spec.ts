import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { describeError, PORTAL_FAILURE_CODES } from '../portal-errors';
import { en } from '../i18n/en';
import { translate } from '../i18n/translate';

/*
 * The portal's refusals, in the reader's language (P6.11).
 *
 * Every refusal used to read "That was refused:" and then the service's English
 * sentence, inside an Urdu page. A refusal whose code the portal knows is now its
 * own sentence in either language; any other keeps that form, because the
 * service's words beat a vague translation. The table is held to the service: a
 * code it does not send would be a translation nobody can ever see.
 */

function repoRoot(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('pnpm-workspace.yaml not found');
    dir = up;
  }
  return dir;
}

function serviceSource(): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        if (name !== '__tests__') walk(full);
      } else if (name.endsWith('.ts')) out.push(readFileSync(full, 'utf8'));
    }
  };
  walk(join(repoRoot(), 'services', 'merchant', 'src'));
  return out.join('\n');
}

describe('portal refusals', () => {
  it('are codes the merchant service sends, each with its words', () => {
    const source = serviceSource();
    for (const code of PORTAL_FAILURE_CODES) {
      const sent = source.includes(`issue: '${code}'`) || new RegExp(`(conflict|bad)\\('${code}'`).test(source);
      expect(sent, code).toBe(true);
      expect(en[`m.fail.${code}` as keyof typeof en], code).toBeTruthy();
    }
  });

  it('say a known refusal in the reader’s own words, without the English after it', () => {
    const e = new ApiError(409, 'conflict', 'This payment is being disputed. Resolve the dispute instead of refunding it.', [{ issue: 'payment_disputed' }]);
    const d = describeError(e);
    expect(d).toEqual({ key: 'm.fail.payment_disputed', words: null });
    expect(translate('ur', d.key)).not.toContain('Resolve');
  });

  it('keep the service’s words for a refusal they do not know', () => {
    const e = new ApiError(422, 'validation_error', 'name must be 1–80 characters', [{ field: 'name', issue: 'malformed' }]);
    expect(describeError(e)).toEqual({ key: 'm.err.refused', words: 'name must be 1–80 characters' });
  });
});
