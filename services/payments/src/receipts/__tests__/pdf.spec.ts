import { describe, expect, it } from 'vitest';
import { A4, PdfPage, renderPdf, renderPdfPages, sanitise, widthOf } from '../pdf.js';
import { renderReceipt } from '../receipt.template.js';
import { renderStatement } from '../../activity/statement.js';
import type { ActivityItem } from '../../activity/activity.service.js';

/**
 * A malformed PDF is invisible until a human opens it, which is why these tests
 * assert on the file's *structure* rather than just that bytes came out. The
 * cross-reference table in particular is arithmetic that readers trust
 * absolutely: one wrong offset and the document is rejected, with no clue as to
 * why.
 */

const decode = (b: Buffer) => b.toString('latin1');

/** Re-derives the xref table from the bytes and checks it points where it says. */
function parseXref(pdf: Buffer) {
  const text = decode(pdf);
  const startMatch = /startxref\s+(\d+)/.exec(text);
  expect(startMatch, 'startxref is missing').toBeTruthy();
  const start = Number(startMatch![1]);

  const table = text.slice(start);
  expect(table.startsWith('xref'), 'startxref does not point at the table').toBe(true);

  const entries = [...table.matchAll(/^(\d{10}) (\d{5}) n $/gm)].map((m) => Number(m[1]));
  return { start, entries };
}

describe('The PDF writer', () => {
  const simple = () => {
    const page = new PdfPage();
    page.text(50, 50, 'Hello');
    return renderPdf(page, { title: 'Test' });
  };

  it('produces a file readers will recognise', () => {
    const pdf = simple();
    expect(decode(pdf).startsWith('%PDF-1.4')).toBe(true);
    expect(decode(pdf).trimEnd().endsWith('%%EOF')).toBe(true);
  });

  it('records a byte offset for every object, and each one lands on its header', () => {
    // The whole reason to build the file from a buffer whose offsets are
    // recorded as it grows, rather than recomputing them afterwards.
    const pdf = simple();
    const text = decode(pdf);
    const { entries } = parseXref(pdf);

    expect(entries.length).toBeGreaterThanOrEqual(7);
    entries.forEach((offset, i) => {
      expect(text.slice(offset, offset + 12), `object ${i + 1}`).toMatch(
        new RegExp(`^${i + 1} 0 obj`),
      );
    });
  });

  it('keeps every xref entry exactly 20 bytes', () => {
    // Readers index into the table arithmetically. A short line does not
    // shift one entry — it corrupts every entry after it.
    const pdf = simple();
    const table = decode(pdf).slice(parseXref(pdf).start);
    const lines = table.split('\n').filter((l) => /^\d{10} \d{5} [nf] $/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(`${line}\n`.length).toBe(20);
  });

  it('declares a stream length matching the bytes that follow', () => {
    const page = new PdfPage();
    for (let i = 0; i < 40; i++) page.text(50, 50 + i * 12, `Row ${i}`);
    const text = decode(renderPdf(page, { title: 'Long' }));

    const declared = Number(/<< \/Length (\d+) >>/.exec(text)![1]);
    const stream = /stream\n([\s\S]*?)\nendstream/.exec(text)![1];
    // A mismatch here is the single most common way a hand-built PDF fails, and
    // the symptom is a blank page rather than an error.
    expect(Buffer.from(stream, 'latin1').length).toBe(declared);
  });

  it('escapes the characters that would otherwise end a string early', () => {
    const page = new PdfPage();
    page.text(50, 50, 'Lunch (2 people) \\ 50% off');
    const text = decode(renderPdf(page, { title: 'Escapes' }));
    // Unescaped, the ')' would terminate the PDF string and everything after it
    // would be read as operators — a file that opens and renders nonsense.
    expect(text).toContain('(Lunch \\(2 people\\) \\\\ 50% off) Tj');
  });

  it('escapes metadata too, not just page content', () => {
    const page = new PdfPage();
    const text = decode(renderPdf(page, { title: 'Receipt (final)' }));
    expect(text).toContain('/Title (Receipt \\(final\\))');
  });
});

describe('Text sanitisation', () => {
  it('keeps everything the standard-14 fonts can render', () => {
    expect(sanitise('Rent — Flat 4B, £250')).toBe('Rent -- Flat 4B, £250');
  });

  it('transliterates punctuation rather than dropping it', () => {
    // Losing an em-dash or a curly quote changes how the line reads; turning
    // them into their ASCII equivalents does not.
    expect(sanitise('“Ali’s share”')).toBe('"Ali\'s share"');
    expect(sanitise('a…b')).toBe('a...b');
  });

  it('prints a masked card number as stars, not question marks', () => {
    // Every card row in the feed carries "•••• 4242" as its note. The bullet is
    // outside Latin-1, so without a mapping a statement full of card purchases
    // would read "???? 4242" on every line.
    expect(sanitise('•••• 4242')).toBe('**** 4242');
  });

  it('marks unrenderable text visibly rather than silently dropping it', () => {
    // No font is embedded, so Urdu cannot render. A visible '?' is honest; a
    // silent gap looks like the note was empty. Recorded as a known limitation.
    const out = sanitise('ادائیگی');
    expect(out).toMatch(/^\?+$/);
    expect(out.length).toBe('ادائیگی'.length);
  });

  it('never emits a raw control character', () => {
    expect(sanitise('a\u0000bc')).toBe('a?b?c');
  });
});

describe('Text measurement', () => {
  it('scales with size', () => {
    expect(widthOf('Hello', 20, 'Helvetica')).toBeCloseTo(
      widthOf('Hello', 10, 'Helvetica') * 2,
      5,
    );
  });

  it('makes a narrow character narrower than a wide one', () => {
    // If this inverted, right-aligned amounts would drift the wrong way.
    expect(widthOf('i', 10, 'Helvetica')).toBeLessThan(widthOf('W', 10, 'Helvetica'));
  });

  it('measures bold as wider than regular', () => {
    expect(widthOf('1,200.00', 10, 'Helvetica-Bold')).toBeGreaterThan(
      widthOf('1,200.00', 10, 'Helvetica'),
    );
  });
});

describe('The receipt document', () => {
  const data = {
    id: '7f3a91c4-0000-4000-8000-000000000001',
    title: 'Payment sent',
    status: 'settled',
    asset: 'USD',
    amount: '1,200.00',
    fee: '0.00',
    total: '1,200.00',
    from: { name: 'Ayesha Khan' },
    to: { name: 'Faizan Ali' },
    note: 'Rent for August',
    occurredAt: '2026-08-01T09:00:00.000Z',
    entryId: '11111111-2222-4333-8444-555555555555',
    rows: [{ label: 'Type', value: 'Scheduled' }],
  };

  it('renders a valid file', () => {
    const pdf = renderReceipt(data);
    expect(decode(pdf).startsWith('%PDF')).toBe(true);
    const { entries } = parseXref(pdf);
    expect(entries.length).toBeGreaterThan(0);
  });

  it('says everything a person opens a receipt to check', () => {
    const text = decode(renderReceipt(data));
    for (const expected of [
      '1,200.00 USD', // the amount, which is the point
      'SETTLED',
      'Ayesha Khan', // who paid
      'Faizan Ali', // and who was paid
      'Rent for August',
      'Scheduled',
      '1 Aug 2026', // when it happened
      '11111111-2222-4333-8444-555555555555', // the ledger anchor
    ]) {
      expect(text, expected).toContain(expected);
    }
  });

  it('labels the two sides explicitly rather than hedging', () => {
    const text = decode(renderReceipt(data));
    // "To / From: <one name>" was the old bug: it named a single party and left
    // the reader to guess which side they were on.
    expect(text).toContain('(From) Tj');
    expect(text).toContain('(To) Tj');
    expect(text).not.toContain('To / From');
  });

  it('reads the same way round on the recipient’s copy', () => {
    // Direction differs between the two documents; who paid whom does not.
    const received = decode(renderReceipt({ ...data, title: 'Payment received' }));
    const fromAt = received.indexOf('(Ayesha Khan)');
    const toAt = received.indexOf('(Faizan Ali)');
    expect(fromAt).toBeGreaterThan(-1);
    expect(toAt).toBeGreaterThan(fromAt);
  });

  it('states the time in UTC, and says so', () => {
    // A receipt is read months later, often in another timezone. An unlabelled
    // local time is a number nobody can reconcile against anything.
    expect(decode(renderReceipt(data))).toContain('09:00 UTC');
  });

  it('does not claim to be a legal document', () => {
    expect(decode(renderReceipt(data))).toMatch(/no legal or tax standing/i);
  });

  it('survives a note full of PDF-hostile characters', () => {
    const pdf = renderReceipt({ ...data, note: 'Re: (invoice) 50\\50 — “split”' });
    const text = decode(pdf);
    const declared = Number(/<< \/Length (\d+) >>/.exec(text)![1]);
    const stream = /stream\n([\s\S]*?)\nendstream/.exec(text)![1];
    expect(Buffer.from(stream, 'latin1').length).toBe(declared);
    expect(text).toContain('\\(invoice\\)');
  });

  it('fits on one A4 page', () => {
    const text = decode(renderReceipt(data));
    expect(text).toContain(`/MediaBox [0 0 ${A4.width.toFixed(2)} ${A4.height.toFixed(2)}]`);
    expect(text).toContain('/Count 1');
  });
});

/**
 * Multi-page output, which the statement needs and the receipt never exercised.
 *
 * The single-page writer hard-coded every object reference. That is readable at
 * one page and wrong at two, because each extra page shifts the numbering of
 * everything above it — and the failure is a file that opens to a blank window
 * rather than an error. So these tests check the *references*, not just that
 * bytes came out.
 */
describe('Multi-page documents', () => {
  const pageWith = (label: string) => {
    const p = new PdfPage();
    p.text(50, 50, label, { size: 12 });
    return p;
  };

  it('declares every page and lists them all in the tree', () => {
    const pdf = renderPdfPages([pageWith('one'), pageWith('two'), pageWith('three')], {
      title: 'three pages',
    });
    const text = decode(pdf);

    expect(text).toContain('/Count 3');
    const kids = /\/Kids \[([^\]]+)\]/.exec(text)?.[1] ?? '';
    expect(kids.match(/\d+ 0 R/g)).toHaveLength(3);
    expect((text.match(/\/Type \/Page[^s]/g) ?? [])).toHaveLength(3);
  });

  it('gives each page its own content stream, in order', () => {
    const pdf = renderPdfPages([pageWith('first'), pageWith('second')], { title: 'two' });
    const text = decode(pdf);

    // Each page must point at a *different* stream. Pointing both at one is the
    // obvious slip and produces a document where every page looks the same.
    const contents = [...text.matchAll(/\/Contents (\d+) 0 R/g)].map((m) => m[1]);
    expect(contents).toHaveLength(2);
    expect(new Set(contents).size).toBe(2);
    expect(text.indexOf('(first)')).toBeLessThan(text.indexOf('(second)'));
  });

  it('keeps the xref honest as pages are added', () => {
    for (const count of [1, 2, 5]) {
      const pdf = renderPdfPages(
        Array.from({ length: count }, (_, i) => pageWith(`p${i}`)),
        { title: `${count} pages` },
      );
      const { entries } = parseXref(pdf);
      const text = decode(pdf);
      entries.forEach((offset, i) => {
        expect(text.slice(offset)).toMatch(new RegExp(`^${i + 1} 0 obj`));
      });
    }
  });

  it('refuses to make a PDF with no pages at all', () => {
    // Rather than emitting a structurally invalid file that a reader rejects
    // with no clue why.
    expect(() => renderPdfPages([], { title: 'empty' })).toThrow(/at least one page/i);
  });
});

describe('The activity statement', () => {
  const item = (i: number): ActivityItem => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    kind: 'payment',
    direction: i % 2 === 0 ? 'in' : 'out',
    status: 'settled',
    asset: 'USD',
    amount: '10.00',
    fee: '0.00',
    total: '10.00',
    from: { name: 'Someone Else', detail: null, isSelf: i % 2 !== 0 },
    to: { name: 'Ayesha Khan', detail: null, isSelf: i % 2 === 0 },
    counterparty: `Counterparty ${i}`,
    counterpartyDetail: null,
    note: `Payment number ${i}`,
    occurredAt: `2026-0${(i % 9) + 1}-15T10:00:00.000Z`,
    entryId: null,
    category: 'p2p',
  });

  it('spills onto more pages as rows are added, rather than truncating', () => {
    const short = renderStatement({ ownerName: 'Ayesha Khan', ownerTag: 'ayesha', items: [item(1)] });
    const long = renderStatement({
      ownerName: 'Ayesha Khan',
      ownerTag: 'ayesha',
      items: Array.from({ length: 120 }, (_, i) => item(i)),
    });

    const pagesOf = (b: Buffer) => Number(/\/Count (\d+)/.exec(decode(b))?.[1] ?? 0);
    expect(pagesOf(short)).toBe(1);
    expect(pagesOf(long)).toBeGreaterThan(1);

    // Every row is present, not just the ones that fit on page one.
    const text = decode(long);
    expect(text).toContain('(Counterparty 0)');
    expect(text).toContain('(Counterparty 119)');
    expect(text).toContain('(120 transactions)');
  });

  it('repeats the column headers on every page', () => {
    const pdf = renderStatement({
      ownerName: 'Ayesha Khan',
      ownerTag: 'ayesha',
      items: Array.from({ length: 120 }, (_, i) => item(i)),
    });
    const text = decode(pdf);
    const pages = Number(/\/Count (\d+)/.exec(text)?.[1] ?? 0);
    // A continuation sheet with no headings is a wall of unlabelled numbers.
    expect((text.match(/\(COUNTERPARTY\)/g) ?? []).length).toBe(pages);
  });

  it('totals both directions and nets them', () => {
    const pdf = renderStatement({
      ownerName: 'Ayesha Khan',
      ownerTag: 'ayesha',
      // Four rows: two in, two out, 10.00 each — so in 20, out 20, net 0.
      items: [item(0), item(1), item(2), item(3)],
    });
    const text = decode(pdf);
    expect(text).toContain('(Total received)');
    expect(text).toContain('(Total sent)');
    expect(text).toContain('(20.00 USD)');
    expect(text).toContain('(0.00 USD)');
  });

  /**
   * The first version put the total column at x=548 — past A4's right margin of
   * 547.28 — and right-aligned the amount into the same band, so the two printed
   * on top of each other and every row read `1.90.1L0G6D`. Twenty-one structural
   * checks passed. It took rasterising a page to see it.
   *
   * This reads the text-positioning operators back out and asserts what those
   * checks could not: that nothing overlaps and nothing falls off the page.
   */
  it('never overlaps its columns or runs off the page', () => {
    const pdf = renderStatement({
      ownerName: 'Ayesha Khan',
      ownerTag: 'ayesha',
      items: [
        { ...item(1), amount: '1200.00', total: '1205.00', counterparty: 'A Very Long Name Here' },
        { ...item(2), amount: '9.99', total: '9.99' },
      ],
    });
    const text = decode(pdf);

    // `/F1 9.00 Tf` then `<x> <y> Td` then `(<s>) Tj` — what `PdfPage.build`
    // emits per string. The font and size are captured too: measuring every
    // string with the largest font in use over-estimates and fails honest
    // layouts, which is a checker that cries wolf rather than one that works.
    const placed = [
      ...text.matchAll(/\/(F1|F2) ([\d.]+) Tf\n([\d.]+) ([\d.]+) Td\n\((.*?)\) Tj/g),
    ].map((m) => ({
      font: m[1] === 'F2' ? ('Helvetica-Bold' as const) : ('Helvetica' as const),
      size: Number(m[2]),
      x: Number(m[3]),
      y: Number(m[4]),
      s: m[5],
    }));
    expect(placed.length).toBeGreaterThan(10);

    for (const { x, s, size, font } of placed) {
      expect(x, `"${s}" starts left of the margin`).toBeGreaterThanOrEqual(40);
      const end = x + widthOf(s, size, font);
      expect(end, `"${s}" runs past the right margin`).toBeLessThanOrEqual(A4.width - 40);
    }

    // Rows share a baseline; on any given line the drawn strings must not
    // occupy overlapping horizontal ranges.
    const byLine = new Map<number, typeof placed>();
    for (const p of placed) {
      const line = Math.round(p.y);
      byLine.set(line, [...(byLine.get(line) ?? []), p]);
    }
    for (const [line, cells] of byLine) {
      const sorted = [...cells].sort((a, b) => a.x - b.x);
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const prevEnd = prev.x + widthOf(prev.s, prev.size, prev.font);
        expect(
          sorted[i].x,
          `"${prev.s}" and "${sorted[i].s}" overlap on line ${line}`,
        ).toBeGreaterThanOrEqual(prevEnd - 0.5);
      }
    }
  });

  it('survives a note the standard fonts cannot render', () => {
    const withEmoji = { ...item(1), note: 'Coffee ☕ and ادائیگی' };
    const pdf = renderStatement({
      ownerName: 'Ayesha Khan',
      ownerTag: 'ayesha',
      items: [withEmoji],
    });
    // Sanitised to `?`, never emitted raw — raw bytes here corrupt the page from
    // that point on, which is invisible until somebody opens the file.
    const { entries } = parseXref(pdf);
    expect(entries.length).toBeGreaterThan(0);
    expect(decode(pdf)).not.toContain('☕');
  });
});
