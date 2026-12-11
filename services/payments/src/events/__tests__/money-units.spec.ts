import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Money on the event bus is in **major** units, and no schema can check it.
 *
 * ## The bug this exists for
 *
 * `payout.item.completed` shipped emitting `item.amountMinor` — a raw database
 * string in minor units — where the contract declares `decimalString`. The
 * contract is `/^\d+(\.\d+)?$/`, and `"1000"` satisfies it perfectly while
 * meaning a thousand dollars where ten moved.
 *
 * `validateEvent` passed. The catalogue-conformance suite passed. The payload
 * shape was correct in every checkable way and the number was wrong by a factor
 * of a hundred. A consumer — analytics, a partner webhook, a reconciliation
 * job — would have believed it.
 *
 * ## Why a source scan rather than a runtime check
 *
 * At runtime the two are indistinguishable: `"1000"` is a valid decimal string
 * whatever it means. The only place the difference is visible is where the
 * value is produced, and there it is obvious — major units come out of
 * `toMajor()`, minor units come straight off a row.
 *
 * So this reads the emitters, the same way `template-keys.spec.ts` reads
 * producers to find notification keys. It is deliberately narrow: it looks only
 * inside `buildEvent({ ... })` payloads, only at fields named like money, and
 * it requires each to be produced by `toMajor` or declared with a reason.
 */

const SERVICES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** Payload keys that carry an amount of money. */
const MONEY_KEYS =
  /^(amount|fee|total|totalAmount|paidAmount|requestedAmount|sent|cap|balance|profit|surcharge|received|receiveAmount|sendAmount)$/;

/**
 * Values that are money but are already in major units where they are read.
 *
 * Every entry needs a reason naming *where the conversion happened*, because
 * "it looked fine" is how the original bug got in. The bar: the expression must
 * be traceable to a `toMajor` call or to a client-supplied major-unit string.
 */
const ALREADY_MAJOR: Record<string, string> = {
  'lead.fee':
    'remittance.quoted — `lead` is a QuoteOption whose `fee` was built by ' +
    '`toMajor(feeMinor, sendScale)` when the quote was priced.',
  'lead.sendAmount': 'remittance.quoted — same QuoteOption, same conversion.',
  'lead.receiveAmount': 'remittance.quoted — same QuoteOption, same conversion.',
};

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue;
      sourceFiles(full, found);
    } else if (name.endsWith('.ts')) {
      found.push(full);
    }
  }
  return found;
}

interface Finding {
  where: string;
  key: string;
  value: string;
}

/** Every money-named field inside a `buildEvent({...})` payload. */
function moneyFields(): { findings: Finding[]; emitters: number } {
  const findings: Finding[] = [];
  let emitters = 0;

  for (const service of readdirSync(SERVICES)) {
    let files: string[];
    try {
      files = sourceFiles(join(SERVICES, service, 'src'));
    } catch {
      continue;
    }

    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      if (!src.includes('buildEvent(')) continue;

      // Each `buildEvent(` and the block that follows it. Brace-matched rather
      // than regex-bounded, because these payloads nest.
      let from = src.indexOf('buildEvent(');
      while (from !== -1) {
        emitters++;
        let depth = 0;
        let end = from;
        for (let i = from; i < src.length; i++) {
          if (src[i] === '(') depth++;
          else if (src[i] === ')') {
            depth--;
            if (depth === 0) {
              end = i;
              break;
            }
          }
        }

        const block = src.slice(from, end);
        /*
         * The value runs to the end of the line, commas included.
         *
         * The first version used `[^,\n]+`, which stops at the first comma —
         * and the single most common shape here is
         * `toMajor(BigInt(x), scale)`, which contains one. So the scanner
         * skipped precisely the fields it was written to inspect and reported
         * three findings instead of a dozen. A trailing comma is optional
         * because the last field of a payload has none.
         */
        for (const m of block.matchAll(/^[ \t]*([a-zA-Z]+)\s*:\s*(.+?),?\s*$/gm)) {
          const key = m[1];
          const value = m[2].trim();
          if (!MONEY_KEYS.test(key)) continue;
          findings.push({
            where: `${service}/${file.split(/[\\/]/).pop()}`,
            key,
            value,
          });
        }

        from = src.indexOf('buildEvent(', end);
      }
    }
  }

  return { findings, emitters };
}

const { findings, emitters } = moneyFields();

describe('event payloads carry major units', () => {
  it('found the emitters, so the check cannot pass vacuously', () => {
    // Without this, a moved file or a changed call shape would make the
    // assertion below iterate nothing — which is exactly the silent pass this
    // file exists to prevent.
    expect(emitters, 'no buildEvent calls found — has the emitter shape changed?').toBeGreaterThan(
      10,
    );
    expect(findings.length, 'no money fields found in any event payload').toBeGreaterThan(8);
  });

  it('produces every money field with toMajor, or declares why not', () => {
    const suspect = findings.filter((f) => {
      if (f.value.includes('toMajor(')) return false;
      // A literal, a null, or a ternary of those is not a unit mistake.
      if (/^('[^']*'|"[^"]*"|null|undefined)$/.test(f.value)) return false;
      // Strip a `?? …` fallback and a `String(...)` wrapper before matching the
      // declaration list, so `String(p.amount ?? '')` is judged on `p.amount`.
      const bare = f.value
        .replace(/^String\(/, '')
        .replace(/\s*\?\?[\s\S]*$/, '')
        .replace(/\)$/, '')
        .trim();
      return !(bare in ALREADY_MAJOR);
    });

    expect(
      suspect.map((f) => `${f.where}  ${f.key}: ${f.value}`),
      'These event fields carry money but are not produced by toMajor().\n' +
        'A raw `*Minor` value satisfies the decimalString contract and is wrong by\n' +
        'the asset scale — that is how payout.item.completed shipped reporting\n' +
        '$1,000 where $10 moved. Convert it, or add it to ALREADY_MAJOR with a\n' +
        'reason naming where the conversion happened.',
    ).toEqual([]);
  });

  it('never names a `*Minor` value in a money field', () => {
    /*
     * The specific shape of the original bug, stated directly so the general
     * rule above cannot be satisfied by a clever exclusion.
     *
     * `toMajor(...)` is excluded because a minor value is exactly what it
     * takes — `toMajor(BigInt(item.amountMinor), scale)` is the *fix*, not the
     * bug. The first version of this assertion flagged all 26 correct
     * emitters, which would have been a gate that had to be disabled to pass.
     */
    const minor = findings.filter((f) => /Minor\b/.test(f.value) && !f.value.includes('toMajor('));
    expect(
      minor.map((f) => `${f.where}  ${f.key}: ${f.value}`),
      'a minor-unit value is being emitted in a major-unit field',
    ).toEqual([]);
  });

  it('keeps the exclusion list honest', () => {
    // A stale entry silently weakens the check above, and the next reader has
    // no way to tell which entries still describe something real.
    const seen = new Set(
      findings.map((f) =>
        f.value
          .replace(/^String\(/, '')
          .replace(/\s*\?\?[\s\S]*$/, '')
          .replace(/\)$/, '')
          .trim(),
      ),
    );
    for (const declared of Object.keys(ALREADY_MAJOR)) {
      expect(seen, `ALREADY_MAJOR lists ${declared}, which no emitter uses`).toContain(declared);
    }
  });
});
