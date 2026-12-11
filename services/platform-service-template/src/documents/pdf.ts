/**
 * A minimal PDF writer — receipts and statements (payments, M03 §4) and
 * invoices (merchant, M06). It lived in the payments service until the merchant
 * suite needed the same thing; it moved here rather than being copied, so a fix
 * to the xref arithmetic below reaches every document at once.
 *
 * ## Why write this rather than take a dependency
 *
 * A receipt is a fixed layout of text and rules on one page. `pdfkit` and
 * `puppeteer` solve a far more general problem — arbitrary flowing documents,
 * or a whole browser — and both bring a dependency tree into a service that
 * renders users' financial records. What is actually needed is: place text at a
 * point, draw a line, emit a valid file. That is what follows.
 *
 * ## What is deliberately not supported
 *
 * **Only the standard-14 fonts, so only WinAnsi (Latin-1) text.** No font is
 * embedded, which is what keeps this small — but it also means a receipt cannot
 * render Urdu or Arabic. The app is bilingual, so this is a real limitation and
 * not a hypothetical one: `sanitise()` below replaces anything outside the
 * encoding rather than emitting a broken glyph, and a localised receipt needs a
 * follow-up that embeds a TrueType subset. Recorded in docs/demos/phase-3.md.
 *
 * No images, no compression, no encryption, no multi-page flow. All are easy to
 * add and none are needed yet.
 *
 * ## The one thing that must be exact
 *
 * The cross-reference table holds a byte offset for every object. Off by one and
 * readers reject the file — so offsets are recorded while the body is being
 * assembled, from the same buffer that gets written, rather than recomputed.
 */

/** PDF user-space units are points: 1/72 inch. A4 is 595.28 x 841.89. */
export const A4 = { width: 595.28, height: 841.89 } as const;

export type FontName = 'Helvetica' | 'Helvetica-Bold';

interface TextOp {
  kind: 'text';
  x: number;
  y: number;
  size: number;
  font: FontName;
  text: string;
  grey?: number;
}
interface LineOp {
  kind: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  grey: number;
}
interface RectOp {
  kind: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  grey: number;
}
type Op = TextOp | LineOp | RectOp;

export class PdfPage {
  private readonly ops: Op[] = [];

  text(x: number, y: number, text: string, opts: { size?: number; font?: FontName; grey?: number } = {}) {
    this.ops.push({
      kind: 'text',
      x,
      // Callers think top-down; PDF's origin is bottom-left. Converting here
      // rather than at every call site is the difference between a layout you
      // can read and one you have to mentally invert.
      y: A4.height - y,
      size: opts.size ?? 10,
      font: opts.font ?? 'Helvetica',
      text: sanitise(text),
      ...(opts.grey !== undefined ? { grey: opts.grey } : {}),
    });
    return this;
  }

  /** Right-aligns to `x` — used for every amount, so the column lines up. */
  textRight(x: number, y: number, text: string, opts: { size?: number; font?: FontName; grey?: number } = {}) {
    const size = opts.size ?? 10;
    const font = opts.font ?? 'Helvetica';
    return this.text(x - widthOf(sanitise(text), size, font), y, text, opts);
  }

  line(x1: number, y1: number, x2: number, y2: number, opts: { width?: number; grey?: number } = {}) {
    this.ops.push({
      kind: 'line',
      x1,
      y1: A4.height - y1,
      x2,
      y2: A4.height - y2,
      width: opts.width ?? 0.5,
      grey: opts.grey ?? 0.8,
    });
    return this;
  }

  rect(x: number, y: number, w: number, h: number, grey: number) {
    this.ops.push({ kind: 'rect', x, y: A4.height - y - h, w, h, grey });
    return this;
  }

  /** The page's content stream. */
  build(): string {
    const out: string[] = [];
    let currentGrey: number | null = null;

    for (const op of this.ops) {
      if (op.kind === 'line') {
        out.push(`${fmt(op.grey)} G`, `${fmt(op.width)} w`);
        out.push(`${fmt(op.x1)} ${fmt(op.y1)} m ${fmt(op.x2)} ${fmt(op.y2)} l S`);
        currentGrey = null;
        continue;
      }
      if (op.kind === 'rect') {
        out.push(`${fmt(op.grey)} g`, `${fmt(op.x)} ${fmt(op.y)} ${fmt(op.w)} ${fmt(op.h)} re f`);
        currentGrey = null;
        continue;
      }
      const grey = op.grey ?? 0;
      if (grey !== currentGrey) {
        out.push(`${fmt(grey)} g`);
        currentGrey = grey;
      }
      out.push(
        'BT',
        `/${op.font === 'Helvetica-Bold' ? 'F2' : 'F1'} ${fmt(op.size)} Tf`,
        `${fmt(op.x)} ${fmt(op.y)} Td`,
        `(${escapeText(op.text)}) Tj`,
        'ET',
      );
    }
    return out.join('\n');
  }
}

export interface PdfMeta {
  title: string;
  author?: string;
  subject?: string;
}

/** Assembles one page into a complete PDF file. */
export function renderPdf(page: PdfPage, meta: PdfMeta): Buffer {
  return renderPdfPages([page], meta);
}

/**
 * Assembles any number of pages into one PDF.
 *
 * ## Why the object numbering is computed rather than written out
 *
 * The single-page version hard-coded every reference — `/Kids [3 0 R]`,
 * `/Contents 4 0 R`, fonts at 5 and 6. That is readable at one page and wrong at
 * two, because each extra page shifts everything after it. Here the layout is
 * derived: fonts and metadata sit at fixed low numbers, then pages and their
 * content streams interleave above. The xref table is built from the same
 * offsets, so the two cannot disagree.
 *
 * A statement is the reason this exists — an activity export is however many
 * rows the period contains, and truncating someone's history to fit one sheet of
 * A4 would be the wrong answer to a layout problem.
 */
export function renderPdfPages(pages: PdfPage[], meta: PdfMeta): Buffer {
  if (pages.length === 0) throw new Error('a PDF needs at least one page');

  // 1 catalog, 2 pages-tree, 3 font, 4 font-bold, 5 info, then per page:
  // page object and content stream, in pairs.
  const FIRST_PAGE_OBJ = 6;
  const pageObjNum = (i: number) => FIRST_PAGE_OBJ + i * 2;
  const contentObjNum = (i: number) => FIRST_PAGE_OBJ + i * 2 + 1;

  const kids = pages.map((_, i) => `${pageObjNum(i)} 0 R`).join(' ');

  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Title (${escapeText(sanitise(meta.title))}) ` +
      `/Author (${escapeText(sanitise(meta.author ?? 'FinFusion'))}) ` +
      `/Subject (${escapeText(sanitise(meta.subject ?? ''))}) ` +
      `/Producer (FinFusion) /CreationDate (${pdfDate(new Date())}) >>`,
  ];

  pages.forEach((page, i) => {
    const content = Buffer.from(page.build(), 'latin1');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(A4.width)} ${fmt(A4.height)}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum(i)} 0 R >>`,
    );
    objects.push(
      `<< /Length ${content.length} >>\nstream\n${content.toString('latin1')}\nendstream`,
    );
  });

  return assemble(objects, 5);
}

/** Writes the object table, xref and trailer. `infoObj` is the /Info number. */
function assemble(objects: string[], infoObj: number): Buffer {

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  // A binary comment marks the file as binary for tools that sniff content —
  // without it some transports "helpfully" apply newline translation.
  parts.push(Buffer.from('%\xE2\xE3\xCF\xD3\n', 'latin1'));

  const offsets: number[] = [];
  let position = parts.reduce((n, b) => n + b.length, 0);

  objects.forEach((body, i) => {
    offsets.push(position);
    const chunk = Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`, 'latin1');
    parts.push(chunk);
    position += chunk.length;
  });

  const xrefStart = position;
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    // Exactly 20 bytes per entry, including the trailing space and newline.
    // Readers index into this table arithmetically; a short line breaks it.
    ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoObj} 0 R >>`,
    'startxref',
    String(xrefStart),
    '%%EOF',
    '',
  ].join('\n');

  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

// --- Text handling -----------------------------------------------------------

/**
 * Escapes the three characters that are structural inside a PDF string.
 * Missing one produces a file that opens but renders garbage from that point on
 * — a failure mode that is invisible until someone's note contains a bracket.
 */
function escapeText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Drops anything the standard-14 fonts cannot render.
 *
 * A few common characters are transliterated rather than dropped, because
 * losing the currency symbol or turning an em-dash into nothing changes what
 * the document says. Everything else outside WinAnsi becomes '?' — visible and
 * obviously wrong, which is better than a silent gap that looks intentional.
 */
export function sanitise(input: string): string {
  const mapped = input
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/—/g, '--')
    .replace(/–/g, '-')
    .replace(/…/g, '...')
    // The mask dot in "•••• 4242", which a card row's note carries. Outside
    // Latin-1, so without this every card line would print as "???? 4242".
    .replace(/•/g, '*')
    // eslint-disable-next-line no-irregular-whitespace -- the non-breaking space is what this replace matches; removing it breaks the mojibake fix.
    .replace(/ /g, ' ');

  let out = '';
  for (const ch of mapped) {
    const code = ch.codePointAt(0)!;
    out += code >= 32 && code <= 255 ? ch : '?';
  }
  return out;
}

/**
 * Helvetica advance widths, in 1/1000 em, for the printable ASCII range.
 *
 * Needed only for right-alignment. Hard-coded rather than parsed from an AFM
 * file because these fourteen fonts are frozen by the PDF specification and
 * will never change; shipping a parser for a constant table would be strange.
 */
const HELVETICA_WIDTHS: Record<string, number> = buildWidths(
  ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~',
  [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ],
);

/** Helvetica-Bold is wider; the ratio is close enough for column alignment. */
const BOLD_FACTOR = 1.07;

function buildWidths(chars: string, widths: number[]): Record<string, number> {
  const table: Record<string, number> = {};
  for (let i = 0; i < chars.length; i++) table[chars[i]] = widths[i] ?? 556;
  return table;
}

export function widthOf(text: string, size: number, font: FontName): number {
  let units = 0;
  for (const ch of text) units += HELVETICA_WIDTHS[ch] ?? 556;
  const scale = font === 'Helvetica-Bold' ? BOLD_FACTOR : 1;
  return (units / 1000) * size * scale;
}

/** `D:YYYYMMDDHHmmSSZ` — the format the spec requires for dates. */
function pdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

/** Trims float noise: `12.300000000000001` is not a coordinate anyone wants. */
function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}