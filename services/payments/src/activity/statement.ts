import { A4, PdfPage, renderPdfPages, sanitise, widthOf } from '../receipts/pdf.js';
import type { ActivityItem, ActivityKind } from './activity.service.js';

/**
 * The activity export as a PDF statement (screen 14, "export CSV/PDF").
 *
 * ## Why a statement and not a printed spreadsheet
 *
 * CSV already serves the "give me the data" case, and doing it twice would be
 * pointless. What a PDF is asked for instead is something a person can hand to
 * somebody else — a landlord, an accountant, a visa office. So this is laid out
 * as a statement: who it belongs to, what period it covers, totals in and out,
 * and then the rows.
 *
 * ## Paging is computed, never guessed
 *
 * Rows are placed until the next one would cross the bottom margin, then a new
 * page starts and repeats the column headers. Deciding "about 40 rows a page"
 * would be right until a font size changed.
 *
 * Every string goes through `sanitise` because the standard-14 fonts cannot
 * render what a note might contain — an emoji in "Coffee ☕" would otherwise
 * emit bytes that corrupt the page from that point on.
 */

const MARGIN = 48;
const ROW_HEIGHT = 18;
const BOTTOM = A4.height - MARGIN;
const RIGHT = A4.width - MARGIN;

/**
 * Column geometry.
 *
 * `amountRight` and `totalRight` are the *right* edges of two money columns,
 * because a column of figures is read down its last digit. They are stated as
 * edges rather than start positions after the first version set
 * `total: 548` — past the right margin of 547.28 — and right-aligned the amount
 * into the same band, so the two printed on top of each other. Every structural
 * check passed; it took rendering the page to see it.
 *
 * `noteRight` bounds the free-text column so a long note is truncated instead of
 * running into the figures.
 */
const COL = {
  date: MARGIN,
  kind: 128,
  party: 196,
  note: 300,
  noteRight: 408,
  amountRight: 468,
  totalRight: RIGHT,
} as const;

export interface StatementInput {
  ownerName: string;
  ownerTag: string | null;
  items: ActivityItem[];
  /** Inclusive ISO dates, when the export was filtered. */
  from?: string | undefined;
  to?: string | undefined;
  generatedAt?: Date;
}

/** Truncates to fit `width`, with an ellipsis, measuring the real font. */
function fit(text: string, width: number, size: number): string {
  const clean = sanitise(text);
  if (widthOf(clean, size, 'Helvetica') <= width) return clean;
  let out = clean;
  while (out.length > 1 && widthOf(`${out}...`, size, 'Helvetica') > width) {
    out = out.slice(0, -1);
  }
  return `${out}...`;
}

function header(page: PdfPage, input: StatementInput, pageNo: number, generated: Date): number {
  page.text(MARGIN, MARGIN, 'FinFusion', { size: 18, font: 'Helvetica-Bold' });
  page.text(MARGIN, MARGIN + 20, 'Account statement', { size: 10, grey: 0.4 });

  const who = input.ownerTag ? `${input.ownerName} (@${input.ownerTag})` : input.ownerName;
  page.text(MARGIN, MARGIN + 44, sanitise(who), { size: 11, font: 'Helvetica-Bold' });

  const period =
    input.from || input.to
      ? `${input.from ?? 'the beginning'} to ${input.to ?? 'today'}`
      : 'All activity';
  page.text(MARGIN, MARGIN + 60, period, { size: 9, grey: 0.4 });

  const stamp = `Generated ${generated.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  page.text(RIGHT - widthOf(stamp, 9, 'Helvetica'), MARGIN + 20, stamp, { size: 9, grey: 0.4 });
  const label = `Page ${pageNo}`;
  page.text(RIGHT - widthOf(label, 9, 'Helvetica'), MARGIN + 44, label, { size: 9, grey: 0.4 });

  return MARGIN + 88;
}

function columnHeads(page: PdfPage, y: number): number {
  const opts = { size: 8, font: 'Helvetica-Bold' as const, grey: 0.35 };
  page.text(COL.date, y, 'DATE', opts);
  page.text(COL.kind, y, 'TYPE', opts);
  page.text(COL.party, y, 'COUNTERPARTY', opts);
  page.text(COL.note, y, 'NOTE', opts);
  // Right-aligned to sit over the figures they label.
  page.text(COL.amountRight - widthOf('AMOUNT', 8, 'Helvetica-Bold'), y, 'AMOUNT', opts);
  page.text(COL.totalRight - widthOf('TOTAL', 8, 'Helvetica-Bold'), y, 'TOTAL', opts);
  page.line(MARGIN, y + 6, RIGHT, y + 6, { grey: 0.8 });
  return y + 20;
}

/**
 * Every kind, typed so a new one cannot be added to the feed without a label
 * here. It was `Record<string, string>` with three entries, and bills, top-ups
 * and everything after printed as the raw database word ("remittance",
 * "topup") on a document people hand to a landlord.
 */
const KIND_LABEL: Record<ActivityKind, string> = {
  payment: 'Payment',
  transfer: 'Bank',
  link_payment: 'Link',
  bill: 'Bill',
  topup: 'Top-up',
  donation: 'Donation',
  voucher: 'Voucher',
  remittance: 'Remittance',
  merchant_payment: 'Purchase',
  merchant_refund: 'Refund',
  merchant_withdrawal: 'Business',
  card: 'Card',
  agent_cash: 'Agent cash',
};

export function renderStatement(input: StatementInput): Buffer {
  const generated = input.generatedAt ?? new Date();
  const pages: PdfPage[] = [];

  let page = new PdfPage();
  let pageNo = 1;
  let y = columnHeads(page, header(page, input, pageNo, generated));

  let totalIn = 0;
  let totalOut = 0;

  for (const item of input.items) {
    // Start a new page when this row would cross the bottom margin — measured,
    // not a guessed rows-per-page constant.
    if (y + ROW_HEIGHT > BOTTOM) {
      pages.push(page);
      page = new PdfPage();
      pageNo += 1;
      y = columnHeads(page, header(page, input, pageNo, generated));
    }

    const incoming = item.direction === 'in';
    if (incoming) totalIn += Number(item.total);
    else totalOut += Number(item.total);

    page.text(COL.date, y, item.occurredAt.slice(0, 10), { size: 9 });
    page.text(COL.kind, y, KIND_LABEL[item.kind] ?? item.kind, { size: 9, grey: 0.35 });
    page.text(COL.party, y, fit(item.counterparty, COL.note - COL.party - 8, 9), { size: 9 });
    page.text(COL.note, y, fit(item.note ?? '', COL.noteRight - COL.note, 9), {
      size: 9,
      grey: 0.35,
    });

    // Right-aligned, because a column of money is read down its last digit.
    const sign = incoming ? '+' : '-';
    const amount = `${sign}${item.amount}`;
    page.text(COL.amountRight - widthOf(amount, 9, 'Helvetica'), y, amount, { size: 9 });

    // TOTAL carries the sign too.
    //
    // It did not, and the two columns then disagreed about the same movement on
    // the same line: AMOUNT read `-10.00` while TOTAL beside it read
    // `10.00 USD`. Every row in TOTAL was positive regardless of direction.
    //
    // That is worse than untidy. TOTAL is the column a person reconciles
    // against — it is amount plus fee, the figure that actually left or entered
    // the account — and an unsigned column of it cannot distinguish money out
    // from money in. A receipt gets away without a sign because it describes one
    // movement from one side; a statement mixes directions by definition.
    const total = `${sign}${item.total} ${item.asset}`;
    page.text(COL.totalRight - widthOf(total, 9, 'Helvetica'), y, total, { size: 9, grey: 0.35 });

    y += ROW_HEIGHT;
  }

  // Totals belong at the end of the last page, not on one of their own.
  if (y + 56 > BOTTOM) {
    pages.push(page);
    page = new PdfPage();
    pageNo += 1;
    y = header(page, input, pageNo, generated);
  }

  page.line(MARGIN, y + 4, RIGHT, y + 4, { grey: 0.8 });
  y += 22;

  const asset = input.items[0]?.asset ?? '';
  const summarise = (label: string, value: number, bold = false) => {
    const font = bold ? ('Helvetica-Bold' as const) : ('Helvetica' as const);
    page.text(COL.party, y, label, { size: 10, font });
    const text = `${value.toFixed(2)} ${asset}`;
    page.text(COL.totalRight - widthOf(text, 10, font), y, text, { size: 10, font });
    y += 18;
  };

  summarise('Total received', totalIn);
  summarise('Total sent', totalOut);
  summarise('Net', totalIn - totalOut, true);

  page.text(MARGIN, y + 16, `${input.items.length} transactions`, { size: 9, grey: 0.45 });
  page.text(MARGIN, y + 32, 'Demonstration system — no real money moved.', { size: 8, grey: 0.55 });

  pages.push(page);

  return renderPdfPages(pages, {
    title: `FinFusion statement — ${sanitise(input.ownerName)}`,
    subject: 'Account statement',
  });
}
