/**
 * Runs every workspace's `typecheck` script and reports one verdict.
 *
 *   node scripts/typecheck-all.mjs
 *
 * Seventeen workspaces declare a `typecheck` script and nothing ran them
 * together, so "does the repository compile?" was a question you answered one
 * directory at a time and usually only for the directory you had just touched.
 *
 * It spawns rather than pipes, deliberately. `npm run …` piped through a shell
 * filter can return before the compiler it spawned has finished, which is how
 * P4.6 spent an hour on a build that looked like it had emitted nothing — see
 * `docs/demos/phase-4.md`. `spawnSync` waits for the process it started.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const targets = [];
for (const group of ['packages', 'services', 'apps']) {
  const dir = join(root, group);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    const pkgPath = join(dir, name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.scripts?.typecheck) targets.push({ label: `${group}/${name}`, cwd: join(dir, name) });
  }
}

console.log(`\ntypecheck — ${targets.length} workspaces\n`);

let failed = 0;
for (const t of targets) {
  const res = spawnSync(npm, ['run', 'typecheck'], { cwd: t.cwd, encoding: 'utf8', shell: true });
  const ok = res.status === 0;
  if (!ok) {
    failed++;
    console.log(`  FAIL ${t.label}`);
    // Only the compiler's own lines; npm's banner is noise when something is wrong.
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
      .split('\n')
      .filter((l) => /error TS|\.ts\(\d+,\d+\)/.test(l))
      .slice(0, 8);
    for (const line of out) console.log(`       ${line.trim()}`);
  } else {
    console.log(`  ok   ${t.label}`);
  }
}

console.log(failed === 0 ? `\nAll ${targets.length} typecheck clean.\n` : `\n${failed} failed.\n`);
process.exit(failed === 0 ? 0 : 1);
