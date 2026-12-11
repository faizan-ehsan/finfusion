/**
 * One-off: configure shared library packages for proper dual-mode consumption:
 *  - runtime (node): exports -> dist/index.js (built via tsc)
 *  - dev/typecheck (tsx/tsc): "development" condition -> src/index.ts
 * Adds a build script. Idempotent.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const libs = [
  'packages/config',
  'packages/dto',
  'packages/events',
  'packages/testing',
  'services/platform-service-template',
];

for (const rel of libs) {
  const p = join(root, rel, 'package.json');
  const pkg = JSON.parse(readFileSync(p, 'utf8'));
  pkg.main = './dist/index.js';
  pkg.types = './dist/index.d.ts';
  pkg.exports = {
    '.': {
      types: './dist/index.d.ts',
      development: './src/index.ts',
      default: './dist/index.js',
    },
  };
  pkg.scripts = pkg.scripts ?? {};
  pkg.scripts.build = 'tsc -p tsconfig.json';
  // Keep typecheck as a no-emit check.
  pkg.scripts.typecheck = 'tsc -p tsconfig.json --noEmit';
  writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
  console.log('patched', rel);
}
console.log('done');
