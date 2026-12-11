#!/usr/bin/env node
/**
 * The observability gate.
 *
 * ## Why this exists
 *
 * Phase 4 closed M04 §9 by adding fourteen Grafana panels for bills, payout
 * throughput, remittance latency and savings accrual. The panels were correct.
 * They were also permanently empty, because `prometheus.yml` listed services
 * 3002-3006 and the payments service is on **3007**. Nothing scraped it. Nothing
 * ever had.
 *
 * That survived an audit, a Phase-4 acceptance walk and a release tag, for the
 * reason these things always survive: a dashboard with no data looks exactly
 * like a dashboard of a quiet system, and the gate that checked M04 §9 checked
 * that the panels existed. It was found while adding card-issuing (3008) to the
 * same file for M05 — which is to say, by accident.
 *
 * A metric only works if four separate things are true at once, and each of them
 * lives in a different file that nobody edits at the same time as the others:
 *
 *   A. the service declares it,
 *   B. Prometheus is told to scrape that service,
 *   C. some dashboard charts it,
 *   D. the running service actually serves it.
 *
 * Three of those can be checked without a stack. The fourth needs one, so it is
 * skipped rather than faked when nothing is listening — a gate that passes by
 * not looking is worse than no gate.
 *
 * ## Usage
 *
 *   node scripts/verify-observability.mjs          # A, B, C; D if the stack is up
 *   node scripts/verify-observability.mjs --live   # D is required, not optional
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVICE_PORTS, servicePort } from './ports.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICES = join(ROOT, 'services');
const PROM = join(ROOT, 'infra', 'docker-compose', 'prometheus', 'prometheus.yml');
const DASHBOARDS = join(ROOT, 'infra', 'docker-compose', 'grafana', 'dashboards');
const REQUIRE_LIVE = process.argv.includes('--live');

/**
 * Metrics that are deliberately declared and deliberately not charted.
 *
 * Every entry needs a reason. "We did not get to it" is not one — that is the
 * defect this file exists to find, and an allowlist that absorbs it turns the
 * gate back into decoration.
 */
const UNCHARTED_BY_DESIGN = new Map([
  // Empty, and that is the intended steady state. The first draft of this file
  // pre-populated it with a guess — `finfusion_demo_funding_grants_total`, on
  // the reasoning that a sandbox counter is not worth a panel. The gate then
  // reported it as charted, because money-core.json has had a panel for it since
  // M02. An allowlist written from memory rather than from the tree is a lie
  // that silences a real check, so it was removed rather than kept "just in
  // case".
]);

const problems = [];
const notes = [];
const fail = (m) => problems.push(m);

// --- A. what each service declares -------------------------------------------

/** Every `.ts` file under a directory, skipping build output. */
function sources(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.turbo') continue;
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** service name -> { metric name -> { file, labelled } } */
const declared = new Map();

for (const entry of readdirSync(SERVICES, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const src = join(SERVICES, entry.name, 'src');
  if (!existsSync(src)) continue;

  const found = new Map();
  for (const file of sources(src)) {
    const text = readFileSync(file, 'utf8');
    // `new Counter({ name: 'finfusion_x', ..., labelNames: [...] })`. Matching
    // the declaration block rather than the bare string keeps a metric named in
    // a comment from counting as declared.
    const re = /new\s+(Counter|Gauge|Histogram|Summary)\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
    for (const [, , body] of text.matchAll(re)) {
      const name = body.match(/name:\s*'([^']+)'/)?.[1];
      if (!name?.startsWith('finfusion_')) continue;
      found.set(name, { file: relative(ROOT, file), labelled: /labelNames:/.test(body) });
    }
  }
  if (found.size) declared.set(entry.name, found);
}

if (declared.size === 0) fail('No service declares any finfusion_* metric. That cannot be right.');

// --- B. Prometheus is told to scrape each of them ----------------------------

const prom = readFileSync(PROM, 'utf8');
const scraped = new Set(
  [...prom.matchAll(/host\.docker\.internal:(\d+)/g)].map(([, p]) => Number(p)),
);

for (const [service, metrics] of declared) {
  const port = SERVICE_PORTS[service];
  if (!port) {
    fail(
      `${service} declares ${metrics.size} metric(s) but has no port in SERVICE_PORTS ` +
        `(scripts/ports.mjs). Prometheus cannot be told to scrape a service nobody can locate.`,
    );
    continue;
  }
  if (!scraped.has(port)) {
    fail(
      `prometheus.yml does not scrape ${service} (port ${port}), which declares ` +
        `${metrics.size} metric(s) including ${[...metrics.keys()][0]}. ` +
        `Every panel charting them renders empty, which looks exactly like a quiet system.`,
    );
  }
}

// --- C. every declared metric is on a dashboard, and vice versa --------------

if (!existsSync(DASHBOARDS)) fail(`No Grafana dashboard directory at ${relative(ROOT, DASHBOARDS)}.`);

/** metric name -> dashboards charting it */
const charted = new Map();
const dashboardFiles = existsSync(DASHBOARDS)
  ? readdirSync(DASHBOARDS).filter((f) => f.endsWith('.json'))
  : [];

for (const file of dashboardFiles) {
  const raw = readFileSync(join(DASHBOARDS, file), 'utf8');
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    fail(`${file} is not valid JSON: ${e.message}`);
    continue;
  }

  const exprs = [];
  const collect = (node) => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (node && typeof node === 'object') {
      if (typeof node.expr === 'string') exprs.push(node.expr);
      Object.values(node).forEach(collect);
    }
  };
  collect(doc);

  if (exprs.length === 0) fail(`${file} has no PromQL targets at all.`);

  for (const expr of exprs) {
    for (const [, raw] of expr.matchAll(/\b(finfusion_[a-z0-9_]+)/g)) {
      // Histograms are declared once and exposed as three series. Chart
      // expressions name the derived series; the declaration names the base.
      const base = raw.replace(/_(bucket|count|sum)$/, '');
      if (!charted.has(base)) charted.set(base, new Set());
      charted.get(base).add(file);
    }
  }
}

const allDeclared = new Set([...declared.values()].flatMap((m) => [...m.keys()]));

// Charted but never declared: a typo or a rename that left the panel behind.
for (const [metric, files] of charted) {
  if (!allDeclared.has(metric)) {
    fail(
      `${[...files].join(', ')} charts ${metric}, which no service declares. ` +
        `A renamed metric leaves a panel that will never draw a line.`,
    );
  }
}

// Declared but never charted: the M04 §9 failure, from the other side.
for (const [service, metrics] of declared) {
  for (const [metric, meta] of metrics) {
    if (charted.has(metric)) continue;
    const reason = UNCHARTED_BY_DESIGN.get(metric);
    if (reason) {
      notes.push(`${metric} is uncharted by design — ${reason}`);
      continue;
    }
    fail(
      `${service} declares ${metric} (${meta.file}) and no dashboard charts it. ` +
        `A metric nobody has put on a dashboard is a metric nobody will look at when it matters.`,
    );
  }
}

// --- D. the running service actually serves them -----------------------------

const liveResults = [];
for (const [service, metrics] of declared) {
  const port = servicePort(service);
  if (!port) continue;

  let body;
  try {
    const res = await fetch(`http://localhost:${port}/metrics`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.text();
  } catch (e) {
    const message = `${service} on ${port} is not serving /metrics (${e.message})`;
    if (REQUIRE_LIVE) fail(`${message}. --live was requested, so this is a failure.`);
    else notes.push(`${message} — live check skipped for this service.`);
    continue;
  }

  const exposed = new Set(
    body
      .split('\n')
      .filter((l) => l.startsWith('finfusion_'))
      .map((l) => l.split(/[ {]/)[0].replace(/_(bucket|count|sum)$/, '')),
  );

  for (const [metric, meta] of metrics) {
    if (exposed.has(metric)) {
      liveResults.push(`${service}: ${metric}`);
      continue;
    }
    if (meta.labelled) {
      // prom-client emits nothing for a labelled metric until some label
      // combination has been observed. An idle sandbox is the normal case, so
      // absence here is not evidence of a bug.
      notes.push(`${service}: ${metric} has labels and no observations yet — not asserted.`);
      continue;
    }
    fail(
      `${service} declares ${metric} with no labels, but it is absent from ` +
        `http://localhost:${port}/metrics. The usual cause is registering against ` +
        `prom-client's default registry instead of MetricsService.registry.`,
    );
  }
}

// --- report ------------------------------------------------------------------

const total = [...declared.values()].reduce((n, m) => n + m.size, 0);
console.log(`Services declaring metrics: ${declared.size}`);
console.log(`Metrics declared:           ${total}`);
console.log(`Dashboards:                 ${dashboardFiles.length} (${charted.size} metrics charted)`);
console.log(`Scrape targets:             ${[...scraped].sort((a, b) => a - b).join(', ')}`);
console.log(`Live metrics confirmed:     ${liveResults.length}`);

if (notes.length) {
  console.log('\nNotes:');
  for (const n of notes) console.log(`  - ${n}`);
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}

console.log('\nOBSERVABILITY_OK');
