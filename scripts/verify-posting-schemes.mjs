#!/usr/bin/env node
/**
 * Checks that every worked example in `docs/posting-schemes.md` balances.
 *
 *   node scripts/verify-posting-schemes.mjs
 *
 * ## Why a document needs a test
 *
 * The posting schemes are the specification the ledger implements. Their worked
 * numbers are the part a reader trusts without adding up — which makes an
 * arithmetic slip in the doc worse than one in code, because code gets run.
 * A scheme whose credits do not equal its debits describes a movement that
 * would fail invariant I1 the moment anyone built it, and would be discovered
 * by whoever implemented it, weeks later, in a debugger.
 *
 * The schemes are also edited by hand whenever a phase adds movements. P4.2
 * added six. Nothing was checking the previous nine.
 *
 * ## Integer arithmetic, deliberately
 *
 * Amounts are scaled to `BigInt` by their own decimal places rather than parsed
 * as numbers. Verifying an ADR-006 document — "integer minor units, no floats,
 * ever" — with floating-point arithmetic would be its own kind of joke, and
 * `99.9 + 0.1 === 100` is exactly the comparison that would quietly pass or
 * quietly fail depending on the values chosen.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOC = join(dirname(dirname(fileURLToPath(import.meta.url))), 'docs', 'posting-schemes.md');

/** `4,275` → `4275`; `100.000000` stays. Trailing `(comments)` are dropped. */
function amountOf(raw) {
  return raw.replace(/,/g, '');
}

/** Scale a set of decimal strings to integers on a common denominator. */
function toScaled(values) {
  const places = Math.max(...values.map((v) => (v.split('.')[1] ?? '').length));
  return values.map((v) => {
    const [whole, frac = ''] = v.split('.');
    return BigInt(whole + frac.padEnd(places, '0'));
  });
}

const md = readFileSync(DOC, 'utf8');

/** Each fenced block, with the nearest preceding heading for the message. */
const blocks = [];
{
  let heading = '(no heading)';
  let inBlock = false;
  let current = [];
  for (const line of md.split(/\r?\n/)) {
    if (!inBlock && /^#{2,4}\s/.test(line)) heading = line.replace(/^#+\s*/, '');
    if (line.startsWith('```')) {
      if (inBlock) blocks.push({ heading, lines: current });
      inBlock = !inBlock;
      current = [];
      continue;
    }
    if (inBlock) current.push(line);
  }
}

const POSTING = /^\s*(DR|CR)\s+(\S+)\s+([\d,]+(?:\.\d+)?)/;

let checked = 0;
const failures = [];

for (const { heading, lines } of blocks) {
  // A `#` line starts a new entry — S3, S5 and S15 each hold two. A block with
  // no `#` is a single entry.
  const entries = [];
  let currentEntry = { label: heading, postings: [] };
  for (const line of lines) {
    if (/^\s*#/.test(line)) {
      if (currentEntry.postings.length > 0) entries.push(currentEntry);
      currentEntry = { label: `${heading} — ${line.replace(/^\s*#\s*/, '')}`, postings: [] };
      continue;
    }
    const m = POSTING.exec(line);
    if (m) currentEntry.postings.push({ side: m[1], account: m[2], amount: amountOf(m[3]) });
  }
  if (currentEntry.postings.length > 0) entries.push(currentEntry);

  for (const entry of entries) {
    // A block that is prose or a code sample, not a posting entry.
    if (entry.postings.length === 0) continue;
    checked++;

    if (entry.postings.length < 2) {
      failures.push(`${entry.label}: only ${entry.postings.length} posting — I2 needs at least two`);
      continue;
    }

    const scaled = toScaled(entry.postings.map((p) => p.amount));
    let dr = 0n;
    let cr = 0n;
    scaled.forEach((v, i) => {
      if (v === 0n) failures.push(`${entry.label}: zero-amount posting — I2 forbids it`);
      if (entry.postings[i].side === 'DR') dr += v;
      else cr += v;
    });

    if (dr !== cr) {
      failures.push(
        `${entry.label}: does not balance — DR ${dr} vs CR ${cr}\n` +
          entry.postings.map((p) => `      ${p.side} ${p.account} ${p.amount}`).join('\n'),
      );
    }

    // I1 is per-asset: a single entry may not mix currencies. The asset is the
    // account code's last-or-penultimate segment, so compare the set of codes
    // that look like assets rather than guessing at position.
    const assets = new Set(
      entry.postings.map((p) => {
        const parts = p.account.split(':');
        // `LIABILITY:USER:u1:USD:AVAILABLE` → USD; `INCOME:SYSTEM:FEES:BILL:USD` → USD
        const known = parts.filter((s) => /^[A-Z]{3,5}$/.test(s) && !isStructural(s));
        return known[known.length - 1] ?? '?';
      }),
    );
    if (assets.size > 1) {
      failures.push(
        `${entry.label}: mixes assets ${[...assets].join(', ')} in one entry — I1 is per-asset`,
      );
    }
  }
}

/** Segments that are structure, not an asset code. */
function isStructural(s) {
  return [
    'DR', 'CR', 'ASSET', 'INCOME', 'EQUITY', 'EXPENSE', 'USER', 'SYSTEM', 'FEES',
    'HELD', 'AVAILABLE', 'PENDING', 'SAVINGS', 'P2P', 'FX', 'BILL', 'TOPUP',
    'REMIT', 'WIRE', 'CARD', 'LINK', 'GUEST', 'DEMO', 'CLEARING', 'SETTLEMENT',
    'BILLER', 'OPERATOR', 'CAUSE', 'VOUCHERS', 'OUTSTANDING', 'PROFIT', 'PAID',
    'TREASURY', 'PAYABLE', 'WITHDRAWAL', 'WALLET', 'HOT',
    // M07 (§3g): an agent's FLOAT bucket and the AGENT / LOAN fee domains.
    'AGENT', 'FLOAT', 'LOAN', 'LOANS',
  ].includes(s);
}

console.log(`\n  posting schemes — ${checked} entries checked\n`);
if (failures.length > 0) {
  for (const f of failures) console.error(`    FAIL  ${f}`);
  console.error(`\n  ${failures.length} problem(s)\n`);
  process.exit(1);
}
console.log('  every entry balances, has ≥2 postings, and stays within one asset\n');
