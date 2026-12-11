/**
 * Replaces literal NUL bytes in source with a `\u0000` escape.
 *
 *   node scripts/escape-nul-bytes.mjs services/payments/src/p2p/p2p.service.ts
 *
 * The NULs themselves are correct — a hash field separator that cannot occur in
 * user input, and a test that control characters get sanitised. What is wrong is
 * writing them *literally*, because ripgrep then classifies the file as binary
 * and drops it from every search. `p2p.service.ts` is the payments core and had
 * silently been invisible to the audits this project depends on.
 *
 * Runtime behaviour is identical — one NUL character either way.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const NUL = String.fromCharCode(0);
const ESCAPE = '\\u0000';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('\nUsage: node scripts/escape-nul-bytes.mjs <file>...\n');
  process.exit(1);
}

let changed = 0;
for (const file of files) {
  const buf = readFileSync(file);
  const count = buf.filter((b) => b === 0).length;
  if (count === 0) {
    console.log(`  ${file} — already clean`);
    continue;
  }
  // Latin-1 so every byte round-trips. `NUL` is built with fromCharCode rather
  // than written literally, or this script would have the very problem it
  // exists to fix.
  const text = buf.toString('latin1').split(NUL).join(ESCAPE);
  writeFileSync(file, Buffer.from(text, 'latin1'));
  console.log(`  ${file} — escaped ${count} NUL byte(s)`);
  changed++;
}
console.log(`\n${changed} file(s) changed.\n`);
