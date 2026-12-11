#!/usr/bin/env node
/**
 * `make replay` — re-publish a service's outbox events (M00 §9).
 *
 *   node scripts/replay-outbox.mjs --service payments --since 2026-11-01T00:00:00Z
 *   node scripts/replay-outbox.mjs --service money --topic money.wallet.credited --since 2026-11-14 --apply
 *
 * Every service that emits events writes them to `<schema>.outbox` in the same
 * transaction as the state change, and its relay publishes any row whose
 * `published_at` is null. Replaying is therefore clearing `published_at` (and
 * the attempt counter) on the rows you want sent again: the relay that is
 * already running picks them up on its next tick. Nothing here talks to
 * Redpanda directly, so a replay goes through exactly the path a first
 * delivery did — same envelope, same event id, same retries.
 *
 * Safe to repeat because consumers deduplicate by event id (doc 13, "every
 * consumer is idempotent"). It is still a write to the service's database, so
 * the default is a **dry run** that only counts the rows; `--apply` is needed
 * to change anything, and a `--since` is always required so a typo cannot
 * replay a service's whole history.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// The driver every service already uses, resolved from one of them rather than
// added to the workspace root for a single script.
const postgres = createRequire(new URL('../services/payments/package.json', import.meta.url))('postgres');

const SCHEMAS = {
  money: 'money',
  payments: 'payments',
  'card-issuing': 'cards',
  merchant: 'merchant',
  engagement: 'engagement',
};

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const service = arg('service');
const since = arg('since');
const until = arg('until');
const topic = arg('topic');
const apply = process.argv.includes('--apply');

if (!service || !SCHEMAS[service] || !since || Number.isNaN(Date.parse(since))) {
  console.error(
    'usage: replay-outbox.mjs --service <' +
      Object.keys(SCHEMAS).join('|') +
      '> --since <ISO date> [--until <ISO date>] [--topic <topic>] [--apply]',
  );
  process.exit(2);
}

/** `DATABASE_URL` from the environment, else from the repo's `.env` — the one the services read. */
function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const env = readFileSync(new URL('../.env', import.meta.url), 'utf8');
    const line = env.split(/\r?\n/).find((l) => l.startsWith('DATABASE_URL='));
    if (line) return line.slice('DATABASE_URL='.length).trim();
  } catch {
    /* no .env: fall through to the compose default */
  }
  return 'postgresql://finfusion:finfusion_dev_pw@127.0.0.1:5433/finfusion';
}

const url = databaseUrl();
const sql = postgres(url, { max: 1 });
const table = sql(`${SCHEMAS[service]}.outbox`);

try {
  const where = sql`
    created_at >= ${new Date(since)}
    ${until ? sql`and created_at < ${new Date(until)}` : sql``}
    ${topic ? sql`and topic = ${topic}` : sql``}
    and published_at is not null`;

  const byTopic = await sql`
    select topic, count(*)::int as n from ${table} where ${where} group by topic order by n desc`;
  const total = byTopic.reduce((s, r) => s + r.n, 0);

  console.log(`${service}: ${total} published event(s) match`);
  for (const r of byTopic) console.log(`  ${String(r.n).padStart(6)}  ${r.topic}`);

  if (!apply) {
    console.log('\nDry run — nothing changed. Add --apply to queue these for re-publishing.');
  } else if (total > 0) {
    const res = await sql`
      update ${table} set published_at = null, attempts = 0, last_error = null where ${where}`;
    console.log(`\nQueued ${res.count} event(s); the ${service} relay re-publishes them on its next tick.`);
  }
} finally {
  await sql.end();
}
