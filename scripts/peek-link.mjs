/**
 * Prints the public URL of a seeded payment link, so `/pay/[token]` can be
 * reviewed without a session — it is the one Phase 3 screen a stranger sees.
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

const res = await fetch(`${GW}/links?limit=10`, {
  headers: { authorization: `Bearer ${accessToken}` },
});
const { data } = await res.json();

for (const l of data ?? []) {
  console.log(
    [
      l.url,
      `  id=${l.id}`,
      `  ${l.title ?? '(no title)'} — ${l.amount ?? 'open amount'} ${l.asset}`,
      `  ${l.reusable ? 'reusable' : 'one-time'}, ${l.status}, paid ${l.paidCount}×`,
    ].join('\n'),
  );
}
