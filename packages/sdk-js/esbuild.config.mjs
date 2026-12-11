/**
 * The script-tag bundle: `dist/finfusion.js`, one self-contained file a merchant
 * includes with `<script src=…>` (P06 "embeddable JS SDK"; M06 "SDK embeddable
 * via script tag"). `tsc` builds the ES modules beside it for bundlers and for
 * the server entry; this builds the one file browsers load directly.
 *
 * ES2019, so it runs on the browsers a shop's customers still use; minified,
 * with a source map next to it so a merchant debugging an integration reads
 * the real code.
 */
import { build } from 'esbuild';

await build({
  entryPoints: ['src/global.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2019'],
  minify: true,
  sourcemap: true,
  legalComments: 'none',
  outfile: 'dist/finfusion.js',
  banner: { js: '/*! FinFusion JS SDK — https://finfusion.local/developers */' },
  logLevel: 'warning',
});
