/**
 * Copies non-TS assets (currently *.sql migrations) from a package's src/ to
 * dist/, preserving structure, so compiled services can find them at runtime.
 * Usage: node scripts/copy-assets.mjs <package-dir-relative-to-repo-root>
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';

const pkgDir = process.argv[2];
if (!pkgDir) {
  console.error('usage: node scripts/copy-assets.mjs <package-dir>');
  process.exit(1);
}

const root = process.cwd();
const srcDir = join(root, pkgDir, 'src');
const distDir = join(root, pkgDir, 'dist');
const exts = ['.sql', '.json', '.hbs'];

function walk(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else if (exts.some((e) => full.endsWith(e))) files.push(full);
  }
  return files;
}

let count = 0;
for (const file of walk(srcDir)) {
  const rel = relative(srcDir, file);
  const dest = join(distDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(file, dest);
  count++;
}
console.log(`copied ${count} asset(s) to ${relative(root, distDir)}`);
