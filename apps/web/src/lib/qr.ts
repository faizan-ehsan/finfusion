/**
 * A QR encoder — byte mode, error-correction level M, versions 1–10.
 *
 * ## Why this is here rather than `npm i qrcode`
 *
 * New dependencies cannot currently be installed in this workspace (pnpm 9 on
 * Windows fails linking directory junctions), and QR is a fully specified
 * algorithm — ISO/IEC 18004 — with no ambiguity to get wrong by interpretation.
 * The risk is arithmetic slips, and those are catchable: the test suite decodes
 * this encoder's own output with an independent decoder, which is a far stronger
 * check than asserting on module counts.
 *
 * ## Scope, and why it is enough
 *
 * Versions 1–10 at ECC level M carry up to 271 bytes. The longest thing this app
 * encodes is a payment-link URL (~80 chars), so the ceiling is generous. Level M
 * (~15% recovery) is the usual choice for screens: H would make the code denser
 * for a benefit that only matters on paper that gets dirty.
 *
 * Numeric and alphanumeric modes are deliberately not implemented. They would
 * compress a digits-only payload, but every payload here contains lowercase and
 * punctuation, so byte mode is what would be selected anyway.
 */

// --- Galois field GF(256), generator 0x11D ------------------------------------

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
})();

const gfMul = (a: number, b: number): number =>
  a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];

/** Generator polynomial for `degree` error-correction codewords. */
function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[i + 1], factor);
  }
  return res;
}

// --- Version tables (ECC level M only) ---------------------------------------

/** [total codewords, EC codewords per block, group1 blocks, group2 blocks] */
const VERSIONS: Record<number, [number, number, number, number]> = {
  1: [26, 10, 1, 0],
  2: [44, 16, 1, 0],
  3: [70, 26, 1, 0],
  4: [100, 18, 2, 0],
  5: [134, 24, 2, 0],
  6: [172, 16, 4, 0],
  7: [196, 18, 4, 0],
  8: [242, 22, 2, 2],
  9: [292, 22, 3, 2],
  10: [346, 26, 4, 1],
};

/** Alignment-pattern centre coordinates per version. */
const ALIGN: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const dataCapacity = (version: number): number => {
  const [total, ecPerBlock, g1, g2] = VERSIONS[version];
  return total - ecPerBlock * (g1 + g2);
};

// --- Bit buffer ---------------------------------------------------------------

class Bits {
  readonly bits: number[] = [];
  push(value: number, length: number) {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }
  get length() {
    return this.bits.length;
  }
}

// --- Encoding -----------------------------------------------------------------

export interface QrCode {
  /** Side length in modules, including the quiet zone if requested. */
  size: number;
  /** Row-major booleans; true = dark. */
  modules: boolean[][];
}

export function encodeQr(text: string, quietZone = 4): QrCode {
  const data = new TextEncoder().encode(text);

  // Character-count indicator is 8 bits for versions 1–9 and 16 for 10+, so the
  // header length depends on the version — which depends on the header length.
  // Resolved by trying each version in turn rather than solving it.
  let version = 0;
  for (let v = 1; v <= 10; v++) {
    const countBits = v < 10 ? 8 : 16;
    if (4 + countBits + data.length * 8 <= dataCapacity(v) * 8) {
      version = v;
      break;
    }
  }
  if (!version) {
    throw new Error(`QR payload too long: ${data.length} bytes (max 271 at ECC M)`);
  }

  const [, ecPerBlock, g1Blocks, g2Blocks] = VERSIONS[version];
  const capacity = dataCapacity(version);

  const bits = new Bits();
  bits.push(0b0100, 4); // byte mode
  bits.push(data.length, version < 10 ? 8 : 16);
  for (const b of data) bits.push(b, 8);

  // Terminator, then pad to a byte boundary, then the specified alternating pad.
  bits.push(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0, 1);
  const padBytes = [0xec, 0x11];
  for (let i = 0; bits.length < capacity * 8; i++) bits.push(padBytes[i % 2], 8);

  const codewords = new Uint8Array(capacity);
  for (let i = 0; i < capacity; i++) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits.bits[i * 8 + j];
    codewords[i] = byte;
  }

  // --- Split into blocks, compute EC, interleave ------------------------------
  const totalBlocks = g1Blocks + g2Blocks;
  const g1Len = Math.floor(capacity / totalBlocks);
  const blocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < totalBlocks; i++) {
    const len = i < g1Blocks ? g1Len : g1Len + 1;
    const block = codewords.slice(offset, offset + len);
    offset += len;
    blocks.push(block);
    ecBlocks.push(rsEncode(block, ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxLen = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < maxLen; i++) {
    for (const b of blocks) if (i < b.length) interleaved.push(b[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of ecBlocks) interleaved.push(b[i]);
  }

  // --- Place modules -----------------------------------------------------------
  const size = version * 4 + 17;
  const grid: (boolean | null)[][] = Array.from({ length: size }, () =>
    Array<boolean | null>(size).fill(null),
  );
  const reserved: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );

  const setFn = (r: number, c: number, dark: boolean) => {
    grid[r][c] = dark;
    reserved[r][c] = true;
  };

  // Finder patterns and their separators.
  const finder = (top: number, left: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = top + r;
        const cc = left + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inRing = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark =
          inRing &&
          ((r === 0 || r === 6 || c === 0 || c === 6) ||
            (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFn(rr, cc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns, skipping those that would collide with a finder.
  const centres = ALIGN[version];
  for (const r of centres) {
    for (const c of centres) {
      const nearFinder =
        (r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8);
      if (nearFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Version information — required from version 7 onward, and easy to forget
  // because everything still *looks* like a QR without it. Decoders below
  // version 7 infer the version from the module count; from 7 up they read
  // these two 6x3 blocks, and reject the symbol if they are absent.
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = i % 3;
      setFn(r, size - 11 + c, bit); // top-right block
      setFn(size - 11 + c, r, bit); // bottom-left block, transposed
    }
  }

  // Dark module, and reservation of the format-information areas.
  setFn(size - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) reserved[8][i] = true;
    if (!reserved[i][8]) reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }

  // Data, snaking upward in two-column strips, skipping the timing column.
  let bitIndex = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // the vertical timing pattern occupies column 6
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (reserved[row][col]) continue;
        const byte = interleaved[bitIndex >> 3] ?? 0;
        grid[row][col] = ((byte >> (7 - (bitIndex & 7))) & 1) === 1;
        bitIndex++;
      }
    }
    upward = !upward;
  }

  // --- Masking ------------------------------------------------------------------
  const maskFns: Array<(r: number, c: number) => boolean> = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  let best: boolean[][] | null = null;
  let bestPenalty = Infinity;
  let bestMask = 0;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = grid.map((row) => row.map((v) => v === true));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && maskFns[mask](r, c)) candidate[r][c] = !candidate[r][c];
      }
    }
    applyFormat(candidate, mask, size);
    const penalty = score(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      best = candidate;
      bestMask = mask;
    }
  }
  void bestMask;

  const modules = best!;
  if (quietZone <= 0) return { size, modules };

  const padded = size + quietZone * 2;
  const out = Array.from({ length: padded }, () => Array<boolean>(padded).fill(false));
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) out[r + quietZone][c + quietZone] = modules[r][c]!;
  }
  return { size: padded, modules: out };
}

/** Format information: 5 data bits, BCH(15,5), XOR 0x5412. ECC level M = 0b00. */
function applyFormat(grid: boolean[][], mask: number, size: number) {
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  const bitAt = (i: number) => ((bits >> i) & 1) === 1;

  // Copy one: around the top-left finder.
  for (let i = 0; i <= 5; i++) grid[8][i] = bitAt(i);
  grid[8][7] = bitAt(6);
  grid[8][8] = bitAt(7);
  grid[7][8] = bitAt(8);
  for (let i = 9; i < 15; i++) grid[14 - i][8] = bitAt(i);

  // Copy two: split between the other two finders, so damage to one corner is
  // survivable.
  for (let i = 0; i <= 7; i++) grid[size - 1 - i][8] = bitAt(i);
  for (let i = 8; i < 15; i++) grid[8][size - 15 + i] = bitAt(i);
}

/** ISO 18004 §8.8.2 penalty rules, used to pick the least-confusing mask. */
function score(grid: boolean[][], size: number): number {
  let penalty = 0;

  // Rule 1 — runs of five or more of the same colour.
  const runScore = (line: boolean[]) => {
    let total = 0;
    let run = 1;
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) {
        run++;
      } else {
        if (run >= 5) total += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) total += 3 + (run - 5);
    return total;
  };
  for (let i = 0; i < size; i++) {
    penalty += runScore(grid[i]);
    penalty += runScore(grid.map((row) => row[i]));
  }

  // Rule 2 — 2x2 blocks of one colour.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3 — finder-like 1:1:3:1:1 patterns, which confuse the locator.
  const p1 = [true, false, true, true, true, false, true, false, false, false, false];
  const p2 = [false, false, false, false, true, false, true, true, true, false, true];
  const matches = (line: boolean[], at: number, pattern: boolean[]) =>
    pattern.every((v, k) => line[at + k] === v);
  for (let i = 0; i < size; i++) {
    const row = grid[i];
    const col = grid.map((r) => r[i]);
    for (let j = 0; j + 11 <= size; j++) {
      if (matches(row, j, p1) || matches(row, j, p2)) penalty += 40;
      if (matches(col, j, p1) || matches(col, j, p2)) penalty += 40;
    }
  }

  // Rule 4 — deviation from an even balance of dark and light.
  let dark = 0;
  for (const row of grid) for (const v of row) if (v) dark++;
  const percent = (dark * 100) / (size * size);
  penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return penalty;
}

/** Renders to an SVG path string — sharp at any size, and printable. */
export function qrToSvgPath(code: QrCode): string {
  const parts: string[] = [];
  for (let r = 0; r < code.size; r++) {
    for (let c = 0; c < code.size; c++) {
      if (code.modules[r][c]) parts.push(`M${c} ${r}h1v1h-1z`);
    }
  }
  return parts.join('');
}
