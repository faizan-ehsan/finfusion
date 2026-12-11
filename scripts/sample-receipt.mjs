/**
 * Renders a sample receipt so a human can open one without running the stack.
 *
 *   node scripts/sample-receipt.mjs [outfile]
 *
 * Kept in the repo rather than written and deleted ad hoc: the layout is the one
 * part of the receipt that automated tests cannot judge, so being able to look
 * at it in one command is worth a permanent script.
 */
import { writeFileSync } from 'node:fs';
import { renderReceipt } from '../services/payments/dist/receipts/receipt.template.js';

const out = process.argv[2] ?? 'sample-receipt.pdf';

const pdf = renderReceipt({
  id: '7f3a91c4-0000-4000-8000-000000000001',
  title: 'Payment sent',
  status: 'settled',
  asset: 'USD',
  amount: '1,200.00',
  fee: '2.50',
  total: '1,202.50',
  from: { name: 'Ayesha Khan', detail: '@ayesha' },
  to: { name: 'Faizan Ali', detail: '@faizan' },
  note: 'Rent for August -- flat 4B',
  occurredAt: '2026-08-01T09:00:00.000Z',
  entryId: '11111111-2222-4333-8444-555555555555',
  rows: [
    { label: 'Type', value: 'Scheduled' },
    { label: 'Schedule', value: 'Rent' },
  ],
});

writeFileSync(out, pdf);
console.log(`wrote ${pdf.length} bytes to ${out}`);
