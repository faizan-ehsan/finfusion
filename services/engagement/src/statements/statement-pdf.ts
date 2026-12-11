import { A4, PdfPage, renderPdfPages } from '@finfusion/platform';
import { describeEntry, formatMinor, pktDate, pktDateTime } from './statements.math.js';
import type { LedgerStatement } from '../clients/money.client.js';

const LEFT = 48;
const RIGHT = A4.width - 48;
const TOP = 56;
const BOTTOM = A4.height - 70;
const COL_DATE = LEFT;
const COL_DESC = LEFT + 92;
const COL_IN = 380;
const COL_OUT = 455;
const COL_BAL = RIGHT;

/**
 * The three documents P7.4 makes, written with the platform's own small PDF
 * writer (`@finfusion/platform` documents/pdf.ts) like every receipt, invoice
 * and statement before them. Latin-1 only: a name in Urdu prints as "?", and
 * the app shows it in full.
 */

function footer(pages: PdfPage[], title: string) {
  pages.forEach((p, i) => {
    p.line(LEFT, A4.height - 46, RIGHT, A4.height - 46, { grey: 0.9 });
    p.text(LEFT, A4.height - 34, `FinFusion  -  ${title}`, { size: 8, grey: 0.5 });
    p.textRight(RIGHT, A4.height - 34, `Page ${i + 1} of ${pages.length}`, { size: 8, grey: 0.5 });
  });
}

function header(page: PdfPage, title: string, lines: string[], right: string[]): number {
  page.text(LEFT, TOP, 'FinFusion', { size: 18, font: 'Helvetica-Bold' });
  page.textRight(RIGHT, TOP, title, { size: 16, font: 'Helvetica-Bold', grey: 0.25 });
  let y = TOP + 18;
  for (const l of lines) {
    page.text(LEFT, y, l, { size: 9.5, grey: 0.3 });
    y += 13;
  }
  let ry = TOP + 18;
  for (const r of right) {
    page.textRight(RIGHT, ry, r, { size: 9.5, grey: 0.3 });
    ry += 13;
  }
  return Math.max(y, ry) + 12;
}

function summaryBox(page: PdfPage, y: number, cells: Array<[string, string]>): number {
  page.rect(LEFT - 6, y - 12, RIGHT - LEFT + 12, 38, 0.95);
  const w = (RIGHT - LEFT) / cells.length;
  cells.forEach(([label, value], i) => {
    page.text(LEFT + i * w, y, label.toUpperCase(), { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
    page.text(LEFT + i * w, y + 15, value, { size: 11, font: 'Helvetica-Bold' });
  });
  return y + 44;
}

export interface MonthlyInput {
  holder: string;
  asset: string;
  scale: number;
  period: string;
  from: Date;
  to: Date;
  partial: boolean;
  statement: LedgerStatement;
}

/** The monthly e-statement: opening, every line with a running balance, closing. */
export function renderMonthlyStatement(m: MonthlyInput): Buffer {
  const fmt = (v: bigint | string) => formatMinor(v, m.scale);
  const pages: PdfPage[] = [];
  let page = new PdfPage();
  pages.push(page);
  const title = `${m.asset} statement ${m.period}`;
  let y = header(
    page,
    'ACCOUNT STATEMENT',
    [m.holder, `${m.asset} wallet - available balance`],
    [`${pktDate(m.from)} to ${pktDate(new Date(m.to.getTime() - 1))}`, m.partial ? 'Month to date' : 'Full month', 'Times are Pakistan time'],
  );
  y = summaryBox(page, y, [
    ['Opening balance', `${fmt(m.statement.openingMinor)} ${m.asset}`],
    ['Money in', `${fmt(m.statement.creditsMinor)}`],
    ['Money out', `${fmt(m.statement.debitsMinor)}`],
    ['Closing balance', `${fmt(m.statement.closingMinor)} ${m.asset}`],
  ]);

  const columns = () => {
    page.text(COL_DATE, y, 'DATE', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
    page.text(COL_DESC, y, 'DESCRIPTION', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
    page.textRight(COL_IN, y, 'IN', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
    page.textRight(COL_OUT, y, 'OUT', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
    page.textRight(COL_BAL, y, 'BALANCE', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
    y += 5;
    page.line(LEFT, y, RIGHT, y, { grey: 0.8 });
    y += 12;
  };
  columns();

  let balance = BigInt(m.statement.openingMinor);
  if (m.statement.lines.length === 0) {
    page.text(COL_DESC, y, 'Nothing moved in this period.', { size: 9.5, grey: 0.4 });
    y += 14;
  }
  for (const l of m.statement.lines) {
    if (y + 14 > BOTTOM) {
      page = new PdfPage();
      pages.push(page);
      y = TOP;
      page.text(LEFT, y, `${m.holder} - ${title} (continued)`, { size: 9, grey: 0.4 });
      y += 22;
      columns();
    }
    const amount = BigInt(l.amountMinor);
    balance += l.direction === 'CR' ? amount : -amount;
    page.text(COL_DATE, y, pktDateTime(l.createdAt), { size: 8.5, grey: 0.3 });
    page.text(COL_DESC, y, describeEntry(l.type, l.direction), { size: 9 });
    if (l.direction === 'CR') page.textRight(COL_IN, y, fmt(amount), { size: 9 });
    else page.textRight(COL_OUT, y, fmt(amount), { size: 9 });
    page.textRight(COL_BAL, y, fmt(balance), { size: 9, grey: 0.25 });
    y += 14;
  }

  if (y + 40 > BOTTOM) {
    page = new PdfPage();
    pages.push(page);
    y = TOP;
  }
  y += 10;
  page.line(LEFT, y, RIGHT, y, { grey: 0.85 });
  y += 14;
  page.text(LEFT, y, 'Closing balance', { size: 10, font: 'Helvetica-Bold' });
  page.textRight(COL_BAL, y, `${fmt(m.statement.closingMinor)} ${m.asset}`, { size: 10, font: 'Helvetica-Bold' });
  y += 18;
  const notes = [
    'Every line is a posting in the FinFusion double-entry ledger; the closing balance is read from the ledger, not added up here.',
    'Savings pockets and amounts on hold are separate accounts and are not in this balance.',
  ];
  if (m.statement.truncated) notes.unshift(`This period has ${m.statement.count} lines; the first ${m.statement.lines.length} are shown. The totals above are complete.`);
  for (const n of notes) {
    page.text(LEFT, y, n, { size: 7.5, grey: 0.45 });
    y += 10;
  }

  footer(pages, `${m.holder}  -  ${title}`);
  return renderPdfPages(pages, { title, author: 'FinFusion', subject: 'Monthly e-statement' });
}

export interface TaxSummaryInput {
  holder: string;
  asset: string;
  scale: number;
  period: string;
  label: string;
  buckets: Array<{ name: string; inMinor: bigint; outMinor: bigint }>;
  openingMinor: string;
  closingMinor: string;
  holdings: Array<{ sub: string; balanceMinor: string }>;
}

/** The tax-year summary: totals by kind of movement, for the person's own records. */
export function renderTaxSummary(t: TaxSummaryInput): Buffer {
  const fmt = (v: bigint | string) => formatMinor(v, t.scale);
  const page = new PdfPage();
  const title = `${t.asset} tax summary ${t.period}`;
  let y = header(page, 'TAX SUMMARY', [t.holder, `${t.asset} wallet`], [`Tax year ${t.period}`, t.label]);
  y = summaryBox(page, y, [
    ['Available at start', `${fmt(t.openingMinor)} ${t.asset}`],
    ['Available at end', `${fmt(t.closingMinor)} ${t.asset}`],
  ]);
  page.text(LEFT, y, 'WHAT MOVED', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
  page.textRight(COL_OUT - 60, y, 'MONEY IN', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
  page.textRight(RIGHT, y, 'MONEY OUT', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
  y += 5;
  page.line(LEFT, y, RIGHT, y, { grey: 0.8 });
  y += 13;
  if (t.buckets.length === 0) {
    page.text(LEFT, y, 'Nothing moved in this tax year.', { size: 9.5, grey: 0.4 });
    y += 14;
  }
  for (const b of t.buckets) {
    page.text(LEFT, y, b.name, { size: 9.5 });
    page.textRight(COL_OUT - 60, y, b.inMinor > 0n ? fmt(b.inMinor) : '-', { size: 9.5 });
    page.textRight(RIGHT, y, b.outMinor > 0n ? fmt(b.outMinor) : '-', { size: 9.5 });
    y += 14;
  }
  y += 12;
  page.text(LEFT, y, 'HELD ON 30 JUNE, BY ACCOUNT', { size: 7.5, font: 'Helvetica-Bold', grey: 0.45 });
  y += 5;
  page.line(LEFT, y, RIGHT, y, { grey: 0.8 });
  y += 13;
  for (const h of t.holdings) {
    page.text(LEFT, y, h.sub === 'AVAILABLE' ? 'Available' : h.sub.startsWith('SAVINGS') ? 'Savings pocket' : h.sub.replace(/_/g, ' ').toLowerCase(), { size: 9.5 });
    page.textRight(RIGHT, y, `${fmt(h.balanceMinor)} ${t.asset}`, { size: 9.5 });
    y += 14;
  }
  y += 16;
  for (const n of [
    'A summary for your own records and your tax adviser, read from the FinFusion ledger. It is not tax advice.',
    'FinFusion did not withhold any tax on these amounts. Moves between your own accounts are shown but are not income.',
  ]) {
    page.text(LEFT, y, n, { size: 7.5, grey: 0.45 });
    y += 10;
  }
  footer([page], `${t.holder}  -  ${title}`);
  return renderPdfPages([page], { title, author: 'FinFusion', subject: 'Tax-year summary' });
}

export interface ProofOfFundsInput {
  holder: string;
  asset: string;
  scale: number;
  asOf: Date;
  availableMinor: bigint;
  savingsMinor: bigint;
  since: string | null;
  purpose: string | null;
  addressee: string | null;
  verificationCode: string;
  verifyUrl: string;
}

/** The proof-of-funds letter: what the person holds today, and a code that lets anyone check it. */
export function renderProofOfFunds(p: ProofOfFundsInput): Buffer {
  const fmt = (v: bigint) => formatMinor(v, p.scale);
  const page = new PdfPage();
  let y = header(page, 'PROOF OF FUNDS', ['FinFusion (sandbox)', 'Digital wallet'], [`Date: ${pktDate(p.asOf)}`, `Reference: ${p.verificationCode}`]);
  y += 8;
  page.text(LEFT, y, p.addressee ? `To: ${p.addressee}` : 'To whom it may concern', { size: 10.5, font: 'Helvetica-Bold' });
  y += 26;
  const total = p.availableMinor + p.savingsMinor;
  const body = [
    `This letter confirms that ${p.holder} holds a verified FinFusion wallet${p.since ? `, in use since ${p.since}` : ''}.`,
    `On ${pktDate(p.asOf)} the wallet held the following in ${p.asset}:`,
  ];
  for (const b of body) {
    page.text(LEFT, y, b, { size: 10.5 });
    y += 16;
  }
  y += 6;
  y = summaryBox(page, y, [
    ['Available', `${fmt(p.availableMinor)} ${p.asset}`],
    ['In savings', `${fmt(p.savingsMinor)} ${p.asset}`],
    ['Total', `${fmt(total)} ${p.asset}`],
  ]);
  if (p.purpose) {
    page.text(LEFT, y, `Requested for: ${p.purpose}`, { size: 10 });
    y += 18;
  }
  for (const l of [
    'The figures are read from the FinFusion ledger at the time this letter was made. They describe that moment,',
    'not a promise about the future, and FinFusion has placed no hold on these funds.',
  ]) {
    page.text(LEFT, y, l, { size: 9.5, grey: 0.3 });
    y += 13;
  }
  y += 18;
  page.text(LEFT, y, 'To check this letter is genuine:', { size: 9.5, font: 'Helvetica-Bold' });
  y += 14;
  page.text(LEFT, y, `${p.verifyUrl}  (reference ${p.verificationCode})`, { size: 9.5 });
  y += 30;
  page.text(LEFT, y, 'FinFusion Customer Operations', { size: 10, font: 'Helvetica-Bold' });
  y += 13;
  page.text(LEFT, y, 'This is a sandbox document generated for demonstration. It is not a bank letter.', { size: 8, grey: 0.45 });
  footer([page], `Proof of funds ${p.verificationCode}`);
  return renderPdfPages([page], { title: `Proof of funds ${p.verificationCode}`, author: 'FinFusion', subject: 'Proof of funds' });
}
