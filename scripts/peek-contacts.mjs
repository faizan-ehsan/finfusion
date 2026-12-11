/**
 * Dumps exactly what the recipient picker is handed.
 *
 * `/send` crashes on `name.split(...)` while `/request` renders "No contacts
 * yet" from the same component — so the two screens are being given different
 * data, and guessing which field is missing from a minified stack trace is
 * slower than looking.
 *
 *   node scripts/peek-contacts.mjs
 */
const GW = process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1';

const { accessToken } = await (
  await fetch(`${GW}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'ayesha@finfusion.local',
      password: process.env.SEED_PASSWORD ?? 'Sup3rSecret!23',
    }),
  })
).json();

const H = { authorization: `Bearer ${accessToken}` };

for (const path of ['/payments/favorites', '/payments/recents', '/contacts']) {
  const res = await fetch(`${GW}${path}`, { headers: H });
  const body = await res.json();
  console.log(`\n${path}  ->  ${res.status}`);
  console.log(JSON.stringify(body, null, 2).slice(0, 1400));
}
