/**
 * Checks the PDF statement is a real, readable, multi-page document.
 *
 *   node scripts/verify-statement.mjs
 *
 * Status 200 and `content-type: application/pdf` prove almost nothing — the
 * receipt work in P3.8 shipped a "valid" PDF twice that turned out to be blank
 * or wrong when somebody finally looked at it. So this pulls the bytes apart:
 * header, page count, xref offsets that actually point at their objects, and the
 * text content, which is where a truncated column or a missing name shows up.
 */
import { writeFileSync } from 'node:fs';

const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const OUT = new URL('../statement-sample.pdf', import.meta.url);

let failures = 0;
const check = (label, ok, detail = '') => {
  if (ok) console.log(`  ok   ${label}${detail ? ` — ${detail}` : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const { accessToken } = await (
  await fetch(`${GW}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ayesha@finfusion.local', password: PASSWORD }),
  })
).json();

console.log('\nFinFusion — PDF statement\n');

const res = await fetch(`${GW}/activity/statement`, {
  headers: { authorization: `Bearer ${accessToken}` },
});
check('the endpoint answers', res.status === 200, `HTTP ${res.status}`);
check('as a PDF', (res.headers.get('content-type') ?? '').includes('application/pdf'));
check(
  'named for download',
  (res.headers.get('content-disposition') ?? '').includes('.pdf'),
  res.headers.get('content-disposition') ?? '',
);

const bytes = Buffer.from(await res.arrayBuffer());
writeFileSync(OUT, bytes);
const raw = bytes.toString('latin1');

check('starts with a PDF header', raw.startsWith('%PDF-1.4'), raw.slice(0, 8));
check('ends properly', raw.trimEnd().endsWith('%%EOF'));
check('is a real document, not a stub', bytes.length > 1500, `${bytes.length} bytes`);

// --- Structure ---------------------------------------------------------------
const declared = Number(/\/Count (\d+)/.exec(raw)?.[1] ?? 0);
const pageObjects = (raw.match(/\/Type \/Page[^s]/g) ?? []).length;
check('declares its page count', declared > 0, `${declared}`);
check('and has that many page objects', declared === pageObjects, `${pageObjects} found`);

const kids = /\/Kids \[([^\]]+)\]/.exec(raw)?.[1] ?? '';
check('every page is in the tree', (kids.match(/\d+ 0 R/g) ?? []).length === declared, kids.trim());

// The xref is the part a reader indexes into arithmetically, so a wrong offset
// makes a file that opens and then renders nothing.
const xrefStart = Number(/startxref\s+(\d+)/.exec(raw)?.[1] ?? -1);
check('startxref points inside the file', xrefStart > 0 && xrefStart < bytes.length);
check('and lands on the xref table', raw.slice(xrefStart, xrefStart + 4) === 'xref');

const offsets = [...raw.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
check('has an xref entry per object', offsets.length >= 5 + declared * 2 - 1, `${offsets.length}`);
const misaligned = offsets.filter((o, i) => !new RegExp(`^${i + 1} 0 obj`).test(raw.slice(o)));
check('every offset points at its object', misaligned.length === 0, `${misaligned.length} wrong`);

// --- Content -----------------------------------------------------------------
// Text is written as `(...) Tj`, so the visible words can be read back without a
// PDF library — which is the whole reason the receipt bug went unseen for a day.
const text = [...raw.matchAll(/\((.*?)\)\s*Tj/g)].map((m) => m[1]).join(' ');

check('says who it belongs to', /Ayesha Khan/.test(text), 'Ayesha Khan');
check('is titled a statement', /Account statement/i.test(text));
check('carries the column headers', /DATE/.test(text) && /COUNTERPARTY/.test(text));
check('totals both directions', /Total received/.test(text) && /Total sent/.test(text));
check('states a net', /Net/.test(text));
check('counts the rows', /\d+ transactions/.test(text), /(\d+) transactions/.exec(text)?.[0] ?? '');
check('carries the demo disclaimer', /Demonstration system/i.test(text));
check(
  'shows real counterparties, not placeholders',
  !/a FinFusion user/.test(text),
  /a FinFusion user/.test(text) ? 'placeholder found' : '',
);

console.log(`\n  saved: statement-sample.pdf (${bytes.length} bytes, ${declared} page(s))`);
console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
