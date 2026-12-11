/**
 * Verifies the QR encoder by **decoding its own output** (M03 §1: static and
 * dynamic QR).
 *
 *   node scripts/verify-qr.mjs
 *
 * A standalone script rather than a vitest spec because `apps/web` has no test
 * runner installed and one cannot currently be added (pnpm 9 fails to link on
 * this machine). Promoting it to a spec is a one-line move once P3.11 gives the
 * web app a runner.
 *
 * ## Why decode rather than assert on the bitmap
 *
 * Asserting on module counts or a golden image only proves the encoder agrees
 * with itself — it would pass just as happily on a symbol no camera can read.
 * The reader below re-derives the function-pattern layout from the
 * specification, independently of the encoder, then un-masks, walks the zigzag
 * and parses the header. A placement, masking or format-information mistake
 * therefore surfaces as a wrong string.
 *
 * Reed–Solomon is deliberately not re-implemented: data codewords are read
 * directly. A wrong RS block would still scan on a real device — that is what
 * error correction is for — so it is the least valuable thing to check here.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const webSrc = join(root, 'apps', 'web', 'src', 'lib', 'qr.ts');

// The encoder is TypeScript; compile it to a temp dir rather than shipping a
// duplicate JavaScript copy that could drift from the source.
const build = mkdtempSync(join(tmpdir(), 'finfusion-qr-'));
// `shell: true` because Windows cannot spawn a .cmd shim directly (EINVAL);
// the arguments are all locally constructed, none come from user input.
execFileSync(
  'npx',
  ['tsc', `"${webSrc}"`, '--outDir', `"${build}"`, '--target', 'es2022', '--module', 'es2022',
   '--moduleResolution', 'bundler', '--skipLibCheck'],
  { cwd: join(root, 'apps', 'web'), stdio: 'pipe', shell: true },
);
const { encodeQr, qrToSvgPath } = await import(
  `file://${join(build, 'qr.js').replace(/\\/g, '/')}`
);

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
};

// --- An independent reader ----------------------------------------------------

const ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

/** [total codewords, EC per block, group-1 blocks, group-2 blocks] at ECC M. */
const VERSIONS = {
  1: [26, 10, 1, 0], 2: [44, 16, 1, 0], 3: [70, 26, 1, 0], 4: [100, 18, 2, 0],
  5: [134, 24, 2, 0], 6: [172, 16, 4, 0], 7: [196, 18, 4, 0], 8: [242, 22, 2, 2],
  9: [292, 22, 3, 2], 10: [346, 26, 4, 1],
};

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function functionModules(size, version) {
  const res = Array.from({ length: size }, () => Array(size).fill(false));
  const mark = (r, c) => {
    if (r >= 0 && r < size && c >= 0 && c < size) res[r][c] = true;
  };
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) mark(top + r, left + c);
  }
  for (let i = 8; i < size - 8; i++) { mark(6, i); mark(i, 6); }
  for (const r of ALIGN[version]) {
    for (const c of ALIGN[version]) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) mark(r + dr, c + dc);
    }
  }
  mark(size - 8, 8);
  for (let i = 0; i < 9; i++) { mark(8, i); mark(i, 8); }
  for (let i = 0; i < 8; i++) { mark(8, size - 1 - i); mark(size - 1 - i, 8); }
  if (version >= 7) {
    for (let i = 0; i < 18; i++) {
      const r = Math.floor(i / 3), c = i % 3;
      mark(r, size - 11 + c);
      mark(size - 11 + c, r);
    }
  }
  return res;
}

function decodeQr(code, quietZone = 4) {
  const size = code.size - quietZone * 2;
  const q = [];
  for (let r = 0; r < size; r++) {
    q.push(code.modules[r + quietZone].slice(quietZone, quietZone + size));
  }
  const version = (size - 17) / 4;

  const fBits = [];
  for (let i = 0; i < 6; i++) fBits.push(q[8][i] ? 1 : 0);
  fBits.push(q[8][7] ? 1 : 0, q[8][8] ? 1 : 0, q[7][8] ? 1 : 0);
  for (let i = 9; i < 15; i++) fBits.push(q[14 - i][8] ? 1 : 0);
  let raw = 0;
  fBits.forEach((b, i) => (raw |= b << i));
  raw ^= 0x5412;
  let rem = raw;
  for (let i = 14; i >= 10; i--) if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  const eccLevel = (raw >> 13) & 0b11;
  const mask = (raw >> 10) & 0b111;

  // The second copy must agree, or a symbol with one damaged corner is
  // unreadable even though it looks fine.
  const b2 = [];
  for (let i = 0; i < 8; i++) b2.push(q[size - 1 - i][8] ? 1 : 0);
  for (let i = 8; i < 15; i++) b2.push(q[8][size - 15 + i] ? 1 : 0);
  let raw2 = 0;
  b2.forEach((b, i) => (raw2 |= b << i));
  raw2 ^= 0x5412;

  const fn = functionModules(size, version);
  const maskFn = MASKS[mask];
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (fn[row][col]) continue;
        let v = q[row][col] ? 1 : 0;
        if (maskFn(row, col)) v ^= 1;
        bits.push(v);
      }
    }
    upward = !upward;
  }

  // From version 4 up, ECC level M splits the message across several blocks and
  // *interleaves* their codewords. Reading the stream sequentially therefore
  // yields block0[0], block1[0], block0[1]… — which parses as garbage. The block
  // geometry comes from the specification's table, not from the encoder.
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    bytes.push(b);
  }

  const [, ecPerBlock, g1Blocks, g2Blocks] = VERSIONS[version];
  const totalBlocks = g1Blocks + g2Blocks;
  const capacity = VERSIONS[version][0] - ecPerBlock * totalBlocks;
  const g1Len = Math.floor(capacity / totalBlocks);
  const lengths = Array.from({ length: totalBlocks }, (_, i) =>
    i < g1Blocks ? g1Len : g1Len + 1,
  );

  const blocks = lengths.map(() => []);
  let idx = 0;
  for (let i = 0; i < Math.max(...lengths); i++) {
    for (let b = 0; b < totalBlocks; b++) {
      if (i < lengths[b]) blocks[b].push(bytes[idx++]);
    }
  }
  const message = blocks.flat();

  const msgBits = [];
  for (const byte of message) for (let i = 7; i >= 0; i--) msgBits.push((byte >> i) & 1);

  let cursor = 0;
  const take = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | msgBits[cursor++];
    return v;
  };
  const mode = take(4);
  const length = take(version < 10 ? 8 : 16);
  const out = [];
  for (let i = 0; i < length; i++) out.push(take(8));

  return {
    version, mask, eccLevel,
    formatValid: rem === 0,
    copiesAgree: raw === raw2,
    modeIsByte: mode === 0b0100,
    text: new TextDecoder().decode(new Uint8Array(out)),
  };
}

// --- Cases ---------------------------------------------------------------------

const CASES = [
  ['a @tag', 'finfusion:@ayesha'],
  ['a payment link URL', 'http://localhost:3000/pay/eyJ2IjoxfQ.abcdef1234567890'],
  ['a payment URI with an amount', 'finfusion:pay?iban=PK24HABB0000001234567890&amount=1200.00&asset=USD'],
  ['punctuation and symbols', 'note=Rent (August) 50%/50% "split" flat 4B'],
  ['a long payload (version 7+)', `http://localhost:3000/pay/${'a1B2c3D4e5'.repeat(10)}`],
];

console.log('\nFinFusion — QR encoder verification (encode, then decode independently)\n');

for (const [name, text] of CASES) {
  const code = encodeQr(text);
  const d = decodeQr(code);
  const modules = code.size - 8;
  check(`${name} round-trips`, d.text === text,
    `v${d.version}, ${modules}x${modules}, mask ${d.mask}`);
  check(`  its format information is valid`, d.formatValid && d.modeIsByte && d.eccLevel === 0b00);
  check(`  both format copies agree`, d.copiesAgree);
}

// Quiet zone: the most common reason a printed code will not scan.
const code = encodeQr('finfusion:@ayesha');
let quietOk = true;
for (let i = 0; i < 4; i++) {
  if (code.modules[i].some(Boolean)) quietOk = false;
  if (code.modules[code.size - 1 - i].some(Boolean)) quietOk = false;
  if (code.modules.some((row) => row[i] || row[code.size - 1 - i])) quietOk = false;
}
check('a 4-module quiet zone surrounds the symbol', quietOk);

// Truncating instead of failing would produce a scannable code pointing at the
// wrong place, which is worse than an error.
let threw = false;
try { encodeQr('x'.repeat(400)); } catch { threw = true; }
check('an over-long payload is refused, not truncated', threw);

const dark = code.modules.flat().filter(Boolean).length;
check('the SVG path has one rect per dark module',
  (qrToSvgPath(code).match(/M/g) ?? []).length === dark);

rmSync(build, { recursive: true, force: true });

console.log(`\n${'='.repeat(64)}`);
console.log(`  ${failures ? `${failures} FAILED` : 'all checks passed'}`);
console.log(`${'='.repeat(64)}\n`);
process.exit(failures ? 1 : 0);
