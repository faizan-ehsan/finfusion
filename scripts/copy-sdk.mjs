#!/usr/bin/env node
/**
 * Puts the SDK's script-tag bundle where the web app serves it:
 * `packages/sdk-js/dist/finfusion.js` → `apps/web/public/sdk/finfusion.js`,
 * so `<script src="<web>/sdk/finfusion.js">` — the snippet the portal hands a
 * merchant (P6.3's button `embed`) — loads the SDK.
 *
 * Run by the web app's `build` and `dev` before Next starts. `turbo build`
 * builds `@finfusion/sdk-js` first (the web app depends on it), so the bundle
 * exists; if it does not, this stops the build rather than ship a page whose
 * script 404s.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(root, 'packages', 'sdk-js', 'dist');
const to = join(root, 'apps', 'web', 'public', 'sdk');

if (!existsSync(join(from, 'finfusion.js'))) {
  console.error('copy-sdk: packages/sdk-js/dist/finfusion.js is missing — build @finfusion/sdk-js first (pnpm --filter @finfusion/sdk-js build)');
  process.exit(1);
}
mkdirSync(to, { recursive: true });
for (const file of ['finfusion.js', 'finfusion.js.map']) {
  if (existsSync(join(from, file))) copyFileSync(join(from, file), join(to, file));
}
console.log('copy-sdk: apps/web/public/sdk/finfusion.js');
