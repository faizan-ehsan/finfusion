#!/usr/bin/env node
/**
 * Documentation that keeps its own promises.
 *
 *   node scripts/verify-docs.mjs
 *   pnpm verify:docs
 *
 * Two checks, both from failures this repository actually had.
 *
 * ## 1. A README per service
 *
 * `roadmap/modules/M04-payments-ii.md` §12 Documentation asks for "README per
 * service". Six of the nine had none — `api-gateway`, `auth`, `identity-kyc`,
 * `money`, `notification`, `user-profile` — and nothing noticed for four phases,
 * because a missing file breaks no build.
 *
 * ## 2. Every command a document tells you to run must exist
 *
 * Writing those six READMEs, two of them cited scripts that are not there:
 * `verify-api-standards.mjs` (it is `.js`) and `verify-kyc.js` (it has never
 * existed). Both were written in good faith and both would have sent the next
 * person chasing a file.
 *
 * That is the same fault as a stale `known-gaps.md` entry or the Pay hub's
 * "COMING WITH BILLS & REMITTANCE" banner over three shipped features: a
 * document making a claim about the tree that the tree does not support.
 * `docs/known-gaps.md` has needed this rule stated six separate times. This is
 * the rule as a script.
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};

console.log('\nFinFusion — documentation checks (M04 §12)\n');

// --- 1. A README per service --------------------------------------------------

console.log('README per service');
const services = readdirSync(join(ROOT, 'services'), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  // `hello` is the phase-0 scaffold and `platform-service-template` is the
  // template new services are copied from — neither is a service anyone runs.
  .filter((e) => !['hello', 'platform-service-template'].includes(e.name))
  .map((e) => e.name);

check('there are services to check', services.length >= 6, `${services.length} found`);
for (const s of services) {
  const readme = join(ROOT, 'services', s, 'README.md');
  const lines = existsSync(readme) ? readFileSync(readme, 'utf8').split('\n').length : 0;
  // A floor, not merely existence. A one-line README satisfies "a README exists"
  // and helps nobody, which is the shape every box-ticking check ends up taking.
  check(`${s} has a README worth reading`, lines >= 25, existsSync(readme) ? `${lines} lines` : 'missing');
}

// The packages, likewise (Phase 0–7 audit: M00 §12 asks for READMEs on the
// shared packages, and seven of eight had none). The floor is lower than a
// service's because a package does less — but a title and one line is still not
// a README.
console.log('\nREADME per shared package');
const packages = readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);
check('there are packages to check', packages.length >= 6, `${packages.length} found`);
for (const p of packages) {
  const readme = join(ROOT, 'packages', p, 'README.md');
  const lines = existsSync(readme) ? readFileSync(readme, 'utf8').split('\n').length : 0;
  check(`packages/${p} has a README worth reading`, lines >= 20, existsSync(readme) ? `${lines} lines` : 'missing');
}

// --- 2. Every script a document cites must exist ------------------------------

console.log('\nCommands the documentation tells you to run');

/** Markdown under docs/, the service READMEs, and the roadmap tracker. */
function markdown(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '.git', 'build', 'dist'].includes(e.name)) continue;
      markdown(full, out);
    } else if (e.name.endsWith('.md')) out.push(full);
  }
  return out;
}

const docs = [
  join(ROOT, 'README.md'),
  ...markdown(join(ROOT, 'docs')),
  ...markdown(join(ROOT, 'services')).filter((f) => f.endsWith('README.md')),
  ...markdown(join(ROOT, 'packages')).filter((f) => f.endsWith('README.md')),
  ...(existsSync(join(ROOT, 'roadmap')) ? markdown(join(ROOT, 'roadmap')) : []),
];

/*
 * A runnable script path anywhere in the prose.
 *
 * Deliberately narrow. Matching every path-shaped string would flag the
 * `apps/web/src/...` references these documents make constantly when explaining
 * *why* something is the way it is, and a checker that cries wolf is one people
 * stop reading — which is precisely how the stale entries it exists to catch got
 * there.
 *
 * The leading `(?:dir/)*` is not decoration. Without it the pattern matched the
 * *tail* of `packages/ui/scripts/tokens-to-css.mjs` — a script that exists,
 * cited correctly by `docs/demos/phase-0.md` — and then looked for it at the
 * repository root and reported it missing. This gate's first run produced
 * exactly one failure and it was its own. A checker that misreads its input and
 * blames the document is the fault it is meant to catch, pointed inward.
 */
const cited = new Map();
for (const file of docs) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(/(?:[A-Za-z0-9._-]+\/)*scripts\/[A-Za-z0-9._-]+\.(?:mjs|js|ps1)/g)) {
    if (!cited.has(m[0])) cited.set(m[0], []);
    if (!cited.get(m[0]).includes(file)) cited.get(m[0]).push(file);
  }
}

check('documents cite scripts at all', cited.size >= 10, `${cited.size} distinct`);

const missing = [];
for (const [path, files] of [...cited.entries()].sort()) {
  const there = existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isFile();
  if (!there) missing.push(`${path} (cited by ${files.map((f) => f.replace(ROOT, '.')).join(', ')})`);
}
check(
  'every cited script exists',
  missing.length === 0,
  missing.length ? `\n       ${missing.join('\n       ')}` : `${cited.size} checked`,
);

// --- 3. An ERD names every table its schema declares --------------------------

/*
 * Doc 14 §5 asks each module for an ERD. An ERD is the document most likely to
 * go stale — a migration adds a table and nobody opens the diagram — and a
 * stale one is worse than none, because it is believed. A file under docs/
 * named `erd-*.md` declares the schema it draws with
 * `<!-- erd-schema: <path> -->`; every `<schema>.table('name'` there must
 * appear in one of its diagrams as an entity block.
 */
console.log('\nEntity-relationship diagrams against their schema');
const erds = readdirSync(join(ROOT, 'docs')).filter((f) => /^erd-.*\.md$/.test(f));
check('there is an ERD to check', erds.length >= 1, `${erds.length} found`);
for (const f of erds) {
  const text = readFileSync(join(ROOT, 'docs', f), 'utf8');
  const declared = text.match(/<!--\s*erd-schema:\s*(\S+)\s*-->/)?.[1];
  if (!declared || !existsSync(join(ROOT, declared))) {
    check(`${f} declares the schema it draws`, false, declared ? `${declared} does not exist` : 'no erd-schema comment');
    continue;
  }
  const tables = [...readFileSync(join(ROOT, declared), 'utf8').matchAll(/\.table\(\s*'([a-z0-9_]+)'/g)].map((m) => m[1]);
  const drawn = new Set([...text.matchAll(/^\s{4}([a-z0-9_]+) \{$/gm)].map((m) => m[1]));
  const undrawn = tables.filter((t) => !drawn.has(t));
  const stale = [...drawn].filter((t) => !tables.includes(t));
  check(
    `${f} draws all ${tables.length} tables of ${declared}`,
    tables.length > 0 && undrawn.length === 0 && stale.length === 0,
    undrawn.length || stale.length
      ? `missing: ${undrawn.join(', ') || '—'}; no longer in the schema: ${stale.join(', ') || '—'}`
      : `${drawn.size} entities`,
  );
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks\n`);
process.exit(fail === 0 ? 0 : 1);
