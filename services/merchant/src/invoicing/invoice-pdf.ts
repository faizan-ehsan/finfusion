import { A4, PdfPage, renderPdfPages, sanitise, widthOf, type FontName } from '@finfusion/platform';
import type { invoiceView } from './views.js';

type InvoiceView = ReturnType<typeof invoiceView>;

export interface InvoicePdfInput {
  merchant: { name: string; legalName: string | null; email: string | null; website: string | null; country: string };
  invoice: InvoiceView;
  payments: Array<{ amount: string; paidAt: Date; method: string }>;
}

const LEFT = 48;
const RIGHT = A4.width - 48;
const TOP = 56;
/** Content stops here; the page footer sits below it. */
const BOTTOM = A4.height - 70;

// Item table columns (right edges for the numeric ones).
const COL = { description: LEFT, qty: 352, unit: 425, tax: 478, amount: RIGHT };
const DESCRIPTION_WIDTH = COL.qty - 50 - LEFT;

const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const day = (iso: string | Date | null) => (iso ? dateFmt.format(typeof iso === 'string' ? new Date(iso) : iso) : '—');

/** Breaks text into lines no wider than `width`, honouring the author's own line breaks. */
export function wrap(text: string, width: number, size: number, font: FontName = 'Helvetica'): string[] {
  const out: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (widthOf(sanitise(candidate), size, font) <= width) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      // A single word wider than the column is cut, not allowed to overrun it.
      let rest = word;
      while (widthOf(sanitise(rest), size, font) > width && rest.length > 1) {
        let cut = rest.length - 1;
        while (cut > 1 && widthOf(sanitise(rest.slice(0, cut)), size, font) > width) cut--;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

/**
 * The invoice as a document a business can attach to an email and a customer
 * can file: who, what, how much tax, how much is still owed, and by when.
 *
 * Laid out top-down on A4 with the platform's PDF writer. A long invoice flows
 * onto further pages with the table header repeated, and every page carries
 * "Page n of N" and the invoice number — the two things a printed bill is
 * otherwise most likely to lose.
 *
 * Text outside Latin-1 (Urdu, Arabic) renders as "?" — the writer embeds no
 * font (see `documents/pdf.ts`); the hosted invoice page shows every script.
 */
export function renderInvoicePdf(input: InvoicePdfInput): Buffer {
  const inv = input.invoice;
  const money = (amount: string) => `${amount} ${inv.asset}`;
  const pages: PdfPage[] = [];
  let page = new PdfPage();
  pages.push(page);
  let y = TOP;

  // --- Header -----------------------------------------------------------------------
  page.text(LEFT, y, input.merchant.name, { size: 18, font: 'Helvetica-Bold' });
  page.textRight(RIGHT, y, 'INVOICE', { size: 20, font: 'Helvetica-Bold', grey: 0.25 });
  y += 16;
  const merchantLines = [
    input.merchant.legalName && input.merchant.legalName !== input.merchant.name ? input.merchant.legalName : null,
    input.merchant.country,
    input.merchant.email,
    input.merchant.website,
    inv.merchantTaxId ? `Tax ID ${inv.merchantTaxId}` : null,
  ].filter((l): l is string => Boolean(l));
  let my = y;
  for (const l of merchantLines) {
    page.text(LEFT, my, l, { size: 9, grey: 0.35 });
    my += 12;
  }
  page.textRight(RIGHT, y, inv.number ?? 'Draft', { size: 11, font: 'Helvetica-Bold' });
  const stamp =
    inv.status === 'paid' ? 'PAID' : inv.status === 'void' ? 'VOID' : inv.status === 'draft' ? 'DRAFT' : inv.overdue ? 'OVERDUE' : null;
  if (stamp) page.textRight(RIGHT, y + 16, stamp, { size: 12, font: 'Helvetica-Bold', grey: stamp === 'PAID' ? 0.2 : 0.45 });
  if (inv.mode === 'test') page.textRight(RIGHT, y + 32, 'TEST MODE - not a real bill', { size: 8, grey: 0.45 });
  y = Math.max(my, y + 44) + 14;

  // --- Bill to, and the dates ----------------------------------------------------------
  page.line(LEFT, y, RIGHT, y, { grey: 0.85 });
  y += 18;
  page.text(LEFT, y, 'BILL TO', { size: 8, font: 'Helvetica-Bold', grey: 0.45 });
  const metaX = 360;
  const meta: Array<[string, string]> = [
    ['Issued', day(inv.sentAt)],
    ['Due', day(inv.dueAt)],
    ['Amount due', money(inv.amountDue)],
  ];
  const by = y + 14;
  page.text(LEFT, by, inv.customer.name ?? inv.customer.email ?? 'Customer', { size: 11, font: 'Helvetica-Bold' });
  if (inv.customer.name && inv.customer.email) page.text(LEFT, by + 13, inv.customer.email, { size: 9, grey: 0.35 });
  meta.forEach(([label, value], i) => {
    const rowY = y + i * 15;
    page.text(metaX, rowY, label, { size: 9, grey: 0.4 });
    page.textRight(RIGHT, rowY, value, { size: 9.5, font: i === 2 ? 'Helvetica-Bold' : 'Helvetica' });
  });
  y = Math.max(by + 30, y + 3 * 15) + 16;

  // --- Lines -------------------------------------------------------------------------------
  const tableHeader = () => {
    page.rect(LEFT - 6, y - 11, RIGHT - LEFT + 12, 17, 0.94);
    page.text(COL.description, y, 'Description', { size: 8.5, font: 'Helvetica-Bold', grey: 0.3 });
    page.textRight(COL.qty, y, 'Qty', { size: 8.5, font: 'Helvetica-Bold', grey: 0.3 });
    page.textRight(COL.unit, y, 'Unit price', { size: 8.5, font: 'Helvetica-Bold', grey: 0.3 });
    page.textRight(COL.tax, y, 'Tax', { size: 8.5, font: 'Helvetica-Bold', grey: 0.3 });
    page.textRight(COL.amount, y, 'Amount', { size: 8.5, font: 'Helvetica-Bold', grey: 0.3 });
    y += 18;
  };
  const newPage = () => {
    page = new PdfPage();
    pages.push(page);
    y = TOP;
    page.text(LEFT, y, `${input.merchant.name} - ${inv.number ?? 'Draft invoice'} (continued)`, { size: 9, grey: 0.4 });
    y += 22;
  };
  tableHeader();
  for (const item of inv.items) {
    const lines = wrap(item.description, DESCRIPTION_WIDTH, 9.5);
    const height = lines.length * 12 + 8;
    if (y + height > BOTTOM) {
      newPage();
      tableHeader();
    }
    lines.forEach((l, i) => page.text(COL.description, y + i * 12, l, { size: 9.5 }));
    page.textRight(COL.qty, y, item.quantity, { size: 9.5 });
    page.textRight(COL.unit, y, item.unitAmount, { size: 9.5 });
    page.textRight(COL.tax, y, item.taxRate === '0' ? '-' : `${item.taxRate}%`, { size: 9.5, grey: 0.35 });
    page.textRight(COL.amount, y, item.subtotal, { size: 9.5 });
    y += height;
    page.line(LEFT, y - 6, RIGHT, y - 6, { grey: 0.92 });
  }

  // --- Totals -------------------------------------------------------------------------------
  const totals: Array<[string, string, boolean]> = [
    ['Subtotal', money(inv.subtotal), false],
    [inv.taxLabel, money(inv.tax), false],
    ['Total', money(inv.total), true],
  ];
  if (inv.amountPaid !== '0' && Number(inv.amountPaid) > 0) totals.push(['Paid', `- ${money(inv.amountPaid)}`, false]);
  totals.push(['Amount due', money(inv.amountDue), true]);
  if (y + totals.length * 16 + 10 > BOTTOM) newPage();
  y += 8;
  for (const [label, value, strong] of totals) {
    page.text(metaX, y, label, { size: strong ? 10.5 : 9.5, font: strong ? 'Helvetica-Bold' : 'Helvetica', grey: strong ? 0 : 0.35 });
    page.textRight(RIGHT, y, value, { size: strong ? 10.5 : 9.5, font: strong ? 'Helvetica-Bold' : 'Helvetica' });
    y += 16;
  }

  // --- Payments received ------------------------------------------------------------------------
  if (input.payments.length) {
    y += 10;
    if (y + 20 + input.payments.length * 13 > BOTTOM) newPage();
    page.text(LEFT, y, 'PAYMENTS RECEIVED', { size: 8, font: 'Helvetica-Bold', grey: 0.45 });
    y += 14;
    for (const p of input.payments) {
      if (y > BOTTOM) newPage();
      page.text(LEFT, y, `${day(p.paidAt)}  -  ${p.method === 'FinFusion' ? 'Paid with FinFusion' : `Recorded (${p.method.replace('_', ' ')})`}`, { size: 9, grey: 0.25 });
      page.textRight(RIGHT, y, money(p.amount), { size: 9 });
      y += 13;
    }
  }

  // --- Notes and footer -------------------------------------------------------------------------
  for (const [title, text, grey] of [
    ['NOTES', inv.notes, 0.2],
    [null, inv.footer, 0.45],
  ] as Array<[string | null, string | null, number]>) {
    if (!text) continue;
    y += 14;
    const lines = wrap(text, RIGHT - LEFT, 9);
    if (title) {
      if (y + 14 > BOTTOM) newPage();
      page.text(LEFT, y, title, { size: 8, font: 'Helvetica-Bold', grey: 0.45 });
      y += 13;
    }
    for (const l of lines) {
      if (y > BOTTOM) newPage();
      page.text(LEFT, y, l, { size: 9, grey });
      y += 12;
    }
  }

  if (inv.url && inv.status !== 'paid' && inv.status !== 'void') {
    y += 18;
    if (y > BOTTOM) newPage();
    page.text(LEFT, y, 'Pay online:', { size: 9, font: 'Helvetica-Bold' });
    page.text(LEFT + 56, y, inv.url, { size: 9, grey: 0.25 });
  }

  // --- Every page: where it belongs ---------------------------------------------------------------
  pages.forEach((p, i) => {
    p.line(LEFT, A4.height - 46, RIGHT, A4.height - 46, { grey: 0.9 });
    p.text(LEFT, A4.height - 34, `${inv.number ?? 'Draft invoice'}  -  ${input.merchant.name}`, { size: 8, grey: 0.5 });
    p.textRight(RIGHT, A4.height - 34, `Page ${i + 1} of ${pages.length}`, { size: 8, grey: 0.5 });
  });

  return renderPdfPages(pages, {
    title: `${inv.number ?? 'Draft invoice'} - ${input.merchant.name}`,
    author: input.merchant.name,
    subject: `Invoice for ${inv.total} ${inv.asset}`,
  });
}
