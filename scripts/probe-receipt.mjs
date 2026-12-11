// Is a receipt available for one activity item?
//   node scripts/probe-receipt.mjs <activityId>
const GW = process.env.GW ?? 'http://localhost:8080/api/v1';
const PW = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const id = process.argv[2];
if (!id) {
  console.error('usage: node scripts/probe-receipt.mjs <activityId>');
  process.exit(1);
}

const login = await fetch(`${GW}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'ayesha@finfusion.local', password: PW }),
});
const { accessToken } = await login.json();

const r = await fetch(`${GW}/activity/${id}/receipt`, {
  headers: { authorization: `Bearer ${accessToken}` },
});
console.log(`GET /activity/${id}/receipt -> ${r.status}`);
console.log(`  content-type: ${r.headers.get('content-type')}`);
console.log(`  disposition:  ${r.headers.get('content-disposition')}`);
const buf = Buffer.from(await r.arrayBuffer());
console.log(`  bytes: ${buf.length}`);
console.log(`  head:  ${buf.subarray(0, 60).toString('utf8').replace(/\n/g, ' ')}`);
console.log(
  buf.subarray(0, 4).toString() === '%PDF'
    ? '\n  It is a real PDF. A failing button is the client.\n'
    : '\n  Not a PDF — the server has not produced one.\n',
);
