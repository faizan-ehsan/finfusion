import { PdfPage, renderPdf, A4 } from './pdf.js';

/**
 * The receipt layout.
 *
 * Kept separate from the PDF primitives so the *document* can be reasoned about
 * without the file format getting in the way — and so a test can assert on what
 * the receipt says rather than on how a PDF is assembled.
 */
export interface ReceiptData {
  /** The activity id this receipt is for — printed as the reference. */
  id: string;
  /** 'Payment sent', 'Payment received', 'Bank transfer'… */
  title: string;
  status: string;
  asset: string;
  /** Major units, already formatted: '1,200.00'. */
  amount: string;
  fee: string;
  total: string;
  /**
   * Both sides, always.
   *
   * A receipt that names one party cannot answer "who paid whom", which is the
   * first thing anyone asks of one — and the reason the earlier single
   * `counterparty` field was wrong rather than merely sparse.
   */
  from: { name: string; detail?: string | null };
  to: { name: string; detail?: string | null };
  note?: string | null;
  /** ISO instant the movement completed. */
  occurredAt: string;
  /** The money service's journal entry — the audit anchor. */
  entryId?: string | null;
  /** Extra label/value rows: rail, IBAN, schedule name… */
  rows?: Array<{ label: string; value: string }>;
}

const MARGIN = 56;
const RIGHT = A4.width - MARGIN;
const INK = 0.12;
const MUTED = 0.45;

export function renderReceipt(data: ReceiptData): Buffer {
  const page = new PdfPage();

  // --- Header ---------------------------------------------------------------
  page.rect(0, 0, A4.width, 96, 0.97);
  page.text(MARGIN, 46, 'FinFusion', { size: 20, font: 'Helvetica-Bold', grey: INK });
  page.text(MARGIN, 64, 'Payment receipt', { size: 9.5, grey: MUTED });
  page.textRight(RIGHT, 44, data.title, { size: 12, font: 'Helvetica-Bold', grey: INK });
  page.textRight(RIGHT, 60, `Reference ${short(data.id)}`, { size: 8.5, grey: MUTED });
  page.textRight(RIGHT, 74, formatWhen(data.occurredAt), { size: 8.5, grey: MUTED });

  // --- The number, big ------------------------------------------------------
  // The amount is what someone opens a receipt to check, so it is the one thing
  // readable across a room.
  let y = 150;
  page.text(MARGIN, y, `${data.amount} ${data.asset}`, {
    size: 28,
    font: 'Helvetica-Bold',
    grey: INK,
  });
  page.textRight(RIGHT, y - 4, data.status.toUpperCase(), {
    size: 9,
    font: 'Helvetica-Bold',
    grey: statusGrey(data.status),
  });

  y += 26;
  page.line(MARGIN, y, RIGHT, y, { grey: 0.85 });

  // --- Who paid whom --------------------------------------------------------
  // Named explicitly and in this order, so the document reads the way the money
  // moved rather than leaving the reader to infer their own side.
  y += 26;
  y = row(page, y, 'From', data.from.name);
  if (data.from.detail) y = row(page, y, '', data.from.detail, MUTED);
  y = row(page, y, 'To', data.to.name);
  if (data.to.detail) y = row(page, y, '', data.to.detail, MUTED);

  for (const extra of data.rows ?? []) y = row(page, y, extra.label, extra.value);
  if (data.note) y = row(page, y, 'Note', data.note);

  // --- Money breakdown ------------------------------------------------------
  y += 10;
  page.line(MARGIN, y, RIGHT, y, { grey: 0.85 });
  y += 24;

  y = amountRow(page, y, 'Amount', data.amount, data.asset);
  y = amountRow(page, y, 'Fee', data.fee, data.asset);

  y += 4;
  page.line(MARGIN, y, RIGHT, y, { grey: 0.85 });
  y += 22;
  page.text(MARGIN, y, 'Total', { size: 11, font: 'Helvetica-Bold', grey: INK });
  page.textRight(RIGHT, y, `${data.total} ${data.asset}`, {
    size: 11,
    font: 'Helvetica-Bold',
    grey: INK,
  });

  // --- Footer ---------------------------------------------------------------
  const footerY = A4.height - 92;
  page.line(MARGIN, footerY, RIGHT, footerY, { grey: 0.9 });

  if (data.entryId) {
    // The ledger entry is what makes this receipt checkable against the books
    // rather than a nicely formatted assertion.
    page.text(MARGIN, footerY + 20, `Ledger entry ${data.entryId}`, { size: 7.5, grey: MUTED });
  }
  page.text(MARGIN, footerY + 34, `Generated ${formatWhen(new Date().toISOString())}`, {
    size: 7.5,
    grey: MUTED,
  });
  page.text(
    MARGIN,
    footerY + 50,
    'FinFusion is a demonstration system. This document has no legal or tax standing.',
    { size: 7.5, grey: MUTED },
  );

  return renderPdf(page, {
    title: `FinFusion receipt ${short(data.id)}`,
    subject: `${data.title} — ${data.amount} ${data.asset}`,
  });
}

function row(page: PdfPage, y: number, label: string, value: string, grey = 0.12): number {
  if (label) page.text(MARGIN, y, label, { size: 9, grey: MUTED });
  page.text(MARGIN + 130, y, value, { size: 10, grey });
  return y + 22;
}

function amountRow(page: PdfPage, y: number, label: string, value: string, asset: string): number {
  page.text(MARGIN, y, label, { size: 10, grey: MUTED });
  page.textRight(RIGHT, y, `${value} ${asset}`, { size: 10, grey: 0.12 });
  return y + 20;
}

/** Terminal states read darker; anything in flight reads lighter. */
function statusGrey(status: string): number {
  return /settled|completed|paid|succeeded/i.test(status) ? 0.15 : 0.5;
}

/** First segment of a uuid — enough to quote to support, short enough to read. */
function short(id: string): string {
  return id.split('-')[0]?.toUpperCase() ?? id;
}

/**
 * `3 Aug 2026, 14:32 UTC`.
 *
 * UTC and explicitly labelled: a receipt is often read months later, in another
 * timezone, and an unlabelled local time is a number nobody can reconcile.
 */
function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
  );
}
