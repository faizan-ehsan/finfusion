import { A4, PdfPage, renderPdfPages } from '@finfusion/platform';
import type { Statement } from './statements.service.js';

const LEFT = 48;
const RIGHT = A4.width - 48;
const TOP = 56;
const BOTTOM = A4.height - 70;
const COUNT_X = 420;

const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const day = (iso: string) => dateFmt.format(new Date(`${iso.slice(0, 10)}T00:00:00Z`));

/**
 * The fee statement and VAT-ready report as a document a business can file:
 * one section per currency, every figure the JSON statement has, laid out as
 * label and amount so it reads like a bank statement rather than a data dump.
 *
 * Latin-1 only, like every PDF the platform writes (`documents/pdf.ts`): a
 * business name in Urdu prints as "?"; the portal shows it in full.
 */
export function renderStatementPdf(st: Statement): Buffer {
  const pages: PdfPage[] = [];
  let page = new PdfPage();
  pages.push(page);
  let y = TOP;

  const newPage = () => {
    page = new PdfPage();
    pages.push(page);
    y = TOP;
    page.text(LEFT, y, `${st.business.name} - statement ${day(st.period.from)} to ${day(st.period.to)} (continued)`, { size: 9, grey: 0.4 });
    y += 22;
  };
  const room = (h: number) => {
    if (y + h > BOTTOM) newPage();
  };
  const heading = (title: string) => {
    room(40);
    y += 10;
    page.text(LEFT, y, title.toUpperCase(), { size: 8, font: 'Helvetica-Bold', grey: 0.45 });
    y += 6;
    page.line(LEFT, y, RIGHT, y, { grey: 0.85 });
    y += 13;
  };
  const line = (label: string, amount: string, opts: { count?: number | null; strong?: boolean; indent?: boolean } = {}) => {
    room(14);
    const font = opts.strong ? 'Helvetica-Bold' : 'Helvetica';
    page.text(LEFT + (opts.indent ? 12 : 0), y, label, { size: 9.5, font, grey: opts.indent ? 0.3 : 0 });
    if (opts.count !== undefined && opts.count !== null) page.textRight(COUNT_X, y, String(opts.count), { size: 9, grey: 0.4 });
    page.textRight(RIGHT, y, amount, { size: 9.5, font });
    y += 14;
  };

  // --- Header -------------------------------------------------------------------------------
  page.text(LEFT, y, st.business.name, { size: 18, font: 'Helvetica-Bold' });
  page.textRight(RIGHT, y, 'STATEMENT', { size: 20, font: 'Helvetica-Bold', grey: 0.25 });
  y += 16;
  const who = [
    st.business.legalName && st.business.legalName !== st.business.name ? st.business.legalName : null,
    st.business.country,
    st.business.vatNumber ? `VAT / tax number ${st.business.vatNumber}` : null,
  ].filter((l): l is string => Boolean(l));
  let wy = y;
  for (const l of who) {
    page.text(LEFT, wy, l, { size: 9, grey: 0.35 });
    wy += 12;
  }
  page.textRight(RIGHT, y, `${day(st.period.from)} - ${day(st.period.to)}`, { size: 11, font: 'Helvetica-Bold' });
  page.textRight(RIGHT, y + 15, 'Fees, settlements and VAT-ready figures', { size: 8.5, grey: 0.4 });
  if (st.mode === 'test') page.textRight(RIGHT, y + 30, 'TEST MODE - no money moved', { size: 8, grey: 0.45 });
  y = Math.max(wy, y + 44) + 8;

  if (st.currencies.length === 0) {
    heading('Nothing in this period');
    page.text(LEFT, y, 'No payments, refunds, settlements or invoices fell in these dates.', { size: 9.5, grey: 0.35 });
    y += 14;
  }

  for (const c of st.currencies) {
    const a = (v: string) => `${v} ${c.asset}`;
    room(60);
    y += 8;
    page.rect(LEFT - 6, y - 12, RIGHT - LEFT + 12, 20, 0.94);
    page.text(LEFT, y, c.asset, { size: 12, font: 'Helvetica-Bold' });
    page.textRight(COUNT_X, y, 'Count', { size: 8, font: 'Helvetica-Bold', grey: 0.4 });
    page.textRight(RIGHT, y, 'Amount', { size: 8, font: 'Helvetica-Bold', grey: 0.4 });
    y += 14;

    heading('Sales');
    for (const b of c.sales.byMethod) line(b.method === 'wallet' ? 'FinFusion wallet' : 'FinFusion card', a(b.gross), { count: b.payments, indent: true });
    line('Gross sales', a(c.sales.gross), { count: c.sales.payments, strong: true });
    line('Refunded to customers', a(c.refunds.amount), { count: c.refunds.count });

    heading('FinFusion fees');
    for (const b of c.sales.byMethod) line(`${b.method === 'wallet' ? 'Wallet' : 'Card'} at ${b.rate}`, a(b.fees), { count: b.payments, indent: true });
    line('Fees charged', a(c.fees.charged));
    line('Returned with refunds', `- ${a(c.fees.returned)}`, { count: c.refunds.count });
    line('Net fees', a(c.fees.net), { strong: true });

    heading('Reserve and settlement');
    line('Reserve held on these sales (10%)', a(c.reserve.held));
    line('Reserve released', a(c.reserve.released));
    line('Settled from pending', a(c.settlements.settled), { count: c.settlements.runs });
    line('Repaid to FinFusion from lost disputes', `- ${a(c.settlements.recovered)}`);
    line('Made available', a(c.settlements.net), { strong: true });
    line('Withdrawn to the owner wallet', a(c.withdrawals.amount), { count: c.withdrawals.count });

    heading('VAT-ready figures');
    // No invoices issued: the line still prints, so "none" is a stated zero, not a missing section.
    if (c.vat.invoiced.byRate.length === 0) line('Tax you invoiced', a(c.vat.invoiced.tax), { count: 0 });
    for (const r of c.vat.invoiced.byRate) {
      line(`Invoiced at ${r.rate}: taxable`, a(r.taxable), { indent: true });
      line(`Invoiced at ${r.rate}: tax`, a(r.tax), { indent: true });
    }
    if (c.vat.invoiced.byRate.length > 0) {
      line('Taxable invoiced', a(c.vat.invoiced.taxable), { count: c.vat.invoiced.invoices });
      line('Tax you invoiced', a(c.vat.invoiced.tax), { count: c.vat.invoiced.invoices, strong: true });
    }
    line('Sales with no tax breakdown (checkout, links, point of sale)', a(c.vat.otherSales.gross), { count: c.vat.otherSales.payments });
    line('FinFusion fees (net)', a(c.vat.platformFees.net));
    line('Tax itemised on FinFusion fees', a(c.vat.platformFees.taxItemised));
    y += 6;
  }

  room(40);
  y += 12;
  for (const note of [
    'Every amount is a sum of payments, refunds and settlement runs, each traceable to a ledger entry.',
    'Invoiced tax is by issue date. FinFusion fees are flat rates; no tax is itemised on them.',
  ]) {
    page.text(LEFT, y, note, { size: 8, grey: 0.45 });
    y += 11;
  }

  pages.forEach((p, i) => {
    p.line(LEFT, A4.height - 46, RIGHT, A4.height - 46, { grey: 0.9 });
    p.text(LEFT, A4.height - 34, `${st.business.name}  -  statement ${st.period.from} to ${st.period.to}`, { size: 8, grey: 0.5 });
    p.textRight(RIGHT, A4.height - 34, `Page ${i + 1} of ${pages.length}`, { size: 8, grey: 0.5 });
  });

  return renderPdfPages(pages, {
    title: `Statement ${st.period.from} to ${st.period.to} - ${st.business.name}`,
    author: 'FinFusion',
    subject: 'Fee statement and VAT-ready report',
  });
}
