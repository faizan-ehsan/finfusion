#!/usr/bin/env node
/**
 * Runs the web app's tests with whichever vitest the workspace already has.
 *
 * ## Why this exists rather than `"test": "vitest run"`
 *
 * pnpm links binaries per package. `vitest` is a dependency of the services, so
 * `apps/web/node_modules/.bin/vitest` does not exist and the obvious script
 * fails with "'vitest' is not recognized".
 *
 * The obvious fix — add vitest to `apps/web` and install — is not available:
 * this machine has no network, and `pnpm install` offered to remove and
 * reinstall every module directory from scratch, which offline would have
 * destroyed a working install it could not rebuild. That prompt was declined,
 * deliberately.
 *
 * So this finds the vitest already on disk instead. It searches rather than
 * hard-codes a path, because hard-coding `services/payments/node_modules/.bin`
 * would silently break the day payments stops depending on vitest — a failure
 * that would look like "the web tests disappeared" rather than "a path moved".
 *
 * When the machine has network again, the honest fix is one line:
 *   pnpm --filter @finfusion/web add -D vitest
 * and this file can go.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const webDir = join(root, 'apps', 'web');

/** Every place a linked vitest binary might legitimately live. */
function findVitest() {
  const direct = join(webDir, 'node_modules', '.bin', 'vitest.cmd');
  if (existsSync(direct)) return direct;

  const workspaces = join(root, 'services');
  if (existsSync(workspaces)) {
    for (const pkg of readdirSync(workspaces)) {
      const bin = join(workspaces, pkg, 'node_modules', '.bin', 'vitest.cmd');
      if (existsSync(bin)) return bin;
    }
  }

  // Last resort: the store itself. Present even when nothing has linked it.
  const store = join(root, 'node_modules', '.pnpm');
  if (existsSync(store)) {
    const dir = readdirSync(store).find((d) => d.startsWith('vitest@'));
    if (dir) {
      const entry = join(store, dir, 'node_modules', 'vitest', 'vitest.mjs');
      if (existsSync(entry)) return entry;
    }
  }
  return null;
}

const vitest = findVitest();
if (!vitest) {
  console.error(
    '\n  No vitest found anywhere in the workspace.\n' +
      '  Install it for the web app:  pnpm --filter @finfusion/web add -D vitest\n',
  );
  process.exit(1);
}

const passthrough = process.argv.slice(2);
const watch = passthrough.includes('--watch');
const args = vitest.endsWith('.mjs') ? [vitest] : [];
const cmd = vitest.endsWith('.mjs') ? process.execPath : vitest;

const useShell = !vitest.endsWith('.mjs');

const res = spawnSync(
  // Quoted when a shell is involved: the repo path contains a space, and an
  // an unquoted path that contains a space is read as a command plus an argument.
  // Exactly the trap that silently started nothing in restart-dashboard.ps1.
  useShell ? `"${cmd}"` : cmd,
  [...args, watch ? 'watch' : 'run', ...passthrough.filter((a) => a !== '--watch')],
  { cwd: webDir, stdio: 'inherit', shell: useShell },
);

process.exit(res.status ?? 1);
