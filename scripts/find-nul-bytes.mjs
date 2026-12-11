/**
 * Finds NUL bytes in source files.
 *
 * A `\0` in a .ts file is invisible in an editor and tolerated by tsc, but it
 * makes ripgrep treat the file as binary — so it silently drops out of every
 * search, including the audits this project relies on. Two files turned up that
 * way while looking for something else, which is exactly how this kind of thing
 * is found: never on purpose.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `fileURLToPath`, not `.pathname` — the repo may live under a folder whose name has a space
// arrives percent-encoded, which then fails to resolve.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['node_modules', '.git', 'dist', '.next', 'build', 'coverage']);
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|css|ps1|yml|yaml)$/;

const hits = [];
let scanned = 0;

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(path);
    else if (EXT.test(name)) {
      scanned++;
      const buf = readFileSync(path);
      const at = buf.indexOf(0);
      if (at !== -1) {
        const line = buf.subarray(0, at).toString('utf8').split('\n').length;
        hits.push({ path: path.replace(ROOT, ''), at, line, count: buf.filter((b) => b === 0).length });
      }
    }
  }
}

walk(ROOT);

console.log(`\nScanned ${scanned} source files.\n`);
if (hits.length === 0) {
  console.log('  No NUL bytes.\n');
} else {
  for (const h of hits) {
    console.log(`  ${h.path}  —  ${h.count} NUL byte(s), first at offset ${h.at} (line ${h.line})`);
  }
  console.log('');
}
process.exit(hits.length === 0 ? 0 : 1);
