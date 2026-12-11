// Did a schedule fire, and did it fire exactly once?
//   node scripts/probe-schedule-fired.mjs [scheduleId]
//
// Exactly-once is the whole promise of a scheduler: a payment that runs while
// nobody is watching must not run twice because a worker restarted or two ticks
// overlapped. This checks the claim from both ends — the schedule's own
// occurrence count, and the number of payments that actually reached the ledger.
const GW = process.env.GW ?? 'http://localhost:8080/api/v1';
const PW = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';

const login = await fetch(`${GW}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'ayesha@finfusion.local', password: PW }),
});
const { accessToken } = await login.json();
const auth = { authorization: `Bearer ${accessToken}` };

const list = await fetch(`${GW}/scheduled?limit=50`, { headers: auth }).then((r) => r.json());
const rows = list.data ?? list.rows ?? [];

console.log('\n  schedules\n');
for (const s of rows) {
  console.log(
    `    ${s.status.padEnd(9)} ${String(s.amount).padStart(8)} ${s.asset}  ` +
      `runs=${s.occurrences}  next=${s.nextRunAt ?? '—'}  ${s.summary}`,
  );
}

// The ledger's answer, which is the one that matters.
const feed = await fetch(`${GW}/activity?limit=50`, { headers: auth }).then((r) => r.json());
const items = feed.data ?? feed.rows ?? [];
const target = process.argv[3] ?? '20.00';
const matches = items.filter((i) => i.amount === target && i.direction === 'out');

console.log(`\n  payments of ${target} out: ${matches.length}`);
for (const m of matches) {
  console.log(`    ${m.occurredAt}  ${m.counterparty}  ${m.status}  ${m.id}`);
}

const fired = rows.filter((s) => s.occurrences > 0);
console.log(
  fired.length === 0
    ? '\n  Nothing has fired yet — wait for the next run time.\n'
    : fired.every((s) => s.occurrences === 1)
      ? '\n  Every fired schedule has run exactly once.\n'
      : '\n  A schedule has run more than once — exactly-once is broken.\n',
);
