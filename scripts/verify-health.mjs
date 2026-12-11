#!/usr/bin/env node
/**
 * Every service's readiness probe actually checks its dependencies.
 *
 *   node scripts/verify-health.mjs
 *
 * ## Why this exists
 *
 * Shared Context line 9 asks every service for "health/readiness probes". All
 * seven database-backed services had one, and all seven answered
 *
 *     GET /health/ready  →  200 {"status":"ok","info":{},"error":{},"details":{}}
 *
 * from Phase 0 until P5.10. `details` was empty because the Postgres indicator
 * each service registered under `HEALTH_INDICATORS` was never *exported* from
 * its `@Global()` DbModule, and the platform health controller injects that
 * token `@Optional()` with a `[]` default. So the probe checked nothing and
 * said ready — including, had anyone tried, with the database stopped. In a
 * cluster that is traffic routed to pods that cannot serve it, and a rolling
 * deploy that marks a broken release healthy.
 *
 * Nothing failed and nothing logged. The probe was green on every service, which
 * is the property that made it worthless. It was found in P5.10 by reading the
 * response body instead of the status code.
 *
 * ## What it checks
 *
 * - `/health/live` answers 200 — the process is up.
 * - `/health/ready` answers 200 **and** reports `details.database.status: "up"`
 *   for every service that owns a schema. A 200 with no `database` key is a
 *   failure, because that is precisely the broken state.
 *
 * The gateway owns no database, so it is held to liveness only.
 *
 * Preconditions exit 2 (nothing listening); failures exit 1.
 */
import { execFileSync } from 'node:child_process';

import { SERVICE_PORTS, servicePort } from './ports.mjs';

/** Services that own a Postgres schema, and so must report it. */
const DATABASE_BACKED = [
  'auth',
  'identity-kyc',
  'user-profile',
  'notification',
  'money',
  'payments',
  'card-issuing',
  'merchant',
  'engagement',
];

let failures = 0;
let reached = 0;

const check = (label, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};

async function get(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body };
  } catch (e) {
    return { status: 0, body: null, error: e.message };
  }
}

console.log('\nFinFusion — liveness and readiness, per service\n');

for (const service of Object.keys(SERVICE_PORTS)) {
  const port = servicePort(service);
  const base = `http://localhost:${port}`;

  const live = await get(`${base}/health/live`);
  if (live.status === 0) {
    check(`${service} (${port}) is listening`, false, live.error);
    continue;
  }
  reached++;
  check(`${service} /health/live`, live.status === 200, `HTTP ${live.status}`);

  if (!DATABASE_BACKED.includes(service)) continue;

  const ready = await get(`${base}/health/ready`);
  const db = ready.body?.details?.database;
  check(
    `${service} /health/ready checks its database`,
    ready.status === 200 && db?.status === 'up',
    ready.status !== 200
      ? `HTTP ${ready.status} ${JSON.stringify(ready.body)}`
      : db
        ? `database: ${db.status}`
        : `200 with no database in details — the probe is checking nothing: ${JSON.stringify(ready.body)}`,
  );
}

if (reached === 0) {
  console.error('\nPRECONDITION NOT MET: no service is listening. Start the stack:');
  console.error('  powershell -File scripts\\restart-all.ps1\n');
  process.exit(2);
}

/*
 * No advisory lock is left behind on an idle connection.
 *
 * Every relay and job takes a session-level leader lock for the length of a
 * tick. Until P5.10 they took and released it with two separate pool calls,
 * which could land on different connections; the release then failed silently
 * and the lock stayed with an idle connection for the life of the process. A
 * relay that ticks every five seconds delivered a card event 93 seconds late,
 * with nothing else queued, because it could only run when the pool happened to
 * hand it the one connection that still held its lock.
 *
 * A healthy stack holds these for milliseconds per tick. A leaked one is held
 * *continuously* — its connection goes back to the pool and serves other
 * queries, so it is rarely idle for long, which is why "idle for N minutes" is
 * the wrong signature (the first draft of this check used it, and it would have
 * passed the broken build). The right one is presence: sampled eight times
 * across ~12 seconds, spanning several ticks of every job, a (connection, key)
 * pair that appears in every sample is a lock nobody is using. Read from
 * `pg_locks` directly rather than trusting any service to report on itself.
 */
console.log('\n  advisory locks');
try {
  const sample = () =>
    new Set(
      execFileSync(
        'docker',
        [
          'exec',
          '-i',
          'finfusion-postgres-1',
          'psql',
          '-U',
          'finfusion',
          '-d',
          'finfusion',
          '-tAc',
          `SELECT l.pid || ':' || l.classid || ':' || l.objid FROM pg_locks l
            WHERE l.locktype = 'advisory' AND l.granted`,
        ],
        { encoding: 'utf8' },
      )
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    );

  let persistent = sample();
  for (let i = 0; i < 7; i++) {
    await new Promise((r) => setTimeout(r, 1_500));
    const now = sample();
    persistent = new Set([...persistent].filter((k) => now.has(k)));
  }
  // `check(label, ok, detail)` — label first in this file. The first draft passed
  // them in `verify-cards.mjs`'s order, `(ok, label)`, so the label became the
  // condition: a non-empty string, always truthy. It printed "ok false — 8 held
  // throughout" and then PASS, against the very build it was written to catch.
  check(
    'no advisory lock is held continuously across ~12 seconds',
    persistent.size === 0,
    persistent.size === 0
      ? 'every lock seen was released within a tick'
      : `${persistent.size} held throughout (${[...persistent].join(', ')}) — released on a different connection than took it?`,
  );
} catch (e) {
  check(
    'advisory locks could be inspected',
    false,
    `docker exec failed: ${e.message.split('\n')[0]}`,
  );
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
