/**
 * Rewrites physical Tailwind utilities to logical ones so the UI mirrors
 * automatically under `dir="rtl"` (M02 §2).
 *
 *   ml- , mr-      -> ms- , me-
 *   pl- , pr-      -> ps- , pe-
 *   left- , right- -> start- , end-
 *   text-left/right, border-l/r, rounded-l/r
 *
 * Only touches tokens inside className strings, and only when the token stands
 * alone (space/quote/backtick delimited), so `border-lg` or a URL containing
 * "left" is never rewritten.
 *
 *   node scripts/rtl-codemod.js [--write]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'apps', 'web', 'src');
const WRITE = process.argv.includes('--write');

// Ordered: longer prefixes first so `rounded-tl` isn't caught by `rounded-l`.
const RULES = [
  [/(^|[\s"'`])text-left(?=[\s"'`]|$)/g, '$1text-start'],
  [/(^|[\s"'`])text-right(?=[\s"'`]|$)/g, '$1text-end'],
  [/(^|[\s"'`])(-?)ml-/g, '$1$2ms-'],
  [/(^|[\s"'`])(-?)mr-/g, '$1$2me-'],
  [/(^|[\s"'`])pl-/g, '$1ps-'],
  [/(^|[\s"'`])pr-/g, '$1pe-'],
  [/(^|[\s"'`])(-?)left-/g, '$1$2start-'],
  [/(^|[\s"'`])(-?)right-/g, '$1$2end-'],
  [/(^|[\s"'`])border-l(?=[\s"'`]|$)/g, '$1border-s'],
  [/(^|[\s"'`])border-r(?=[\s"'`]|$)/g, '$1border-e'],
  [/(^|[\s"'`])border-l-/g, '$1border-s-'],
  [/(^|[\s"'`])border-r-/g, '$1border-e-'],
  [/(^|[\s"'`])rounded-l(?=[\s"'`]|$)/g, '$1rounded-s'],
  [/(^|[\s"'`])rounded-r(?=[\s"'`]|$)/g, '$1rounded-e'],
  [/(^|[\s"'`])rounded-l-/g, '$1rounded-s-'],
  [/(^|[\s"'`])rounded-r-/g, '$1rounded-e-'],
];

// Variants must survive the rewrite: `sm:ml-2` -> `sm:ms-2`, `lg:left-0` -> `lg:start-0`.
const VARIANT = /(^|[\s"'`])((?:[a-z0-9-]+:)+)/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Applies the rules to one className string body. */
function rewriteClasses(body) {
  return body
    .split(/(\s+)/)
    .map((token) => {
      if (!token.trim()) return token;
      const m = token.match(/^((?:[a-z0-9-]+:)*)(.*)$/);
      const variants = m?.[1] ?? '';
      let base = m?.[2] ?? token;
      for (const [re, to] of RULES) {
        base = ` ${base}`.replace(re, to).slice(1);
      }
      return variants + base;
    })
    .join('');
}

let touched = 0;
let replacements = 0;

for (const file of walk(ROOT)) {
  const src = fs.readFileSync(file, 'utf8');
  // Only rewrite inside className="..." / className={'...'} / cn('...') strings.
  const next = src.replace(
    /(className\s*=\s*["'`]|className\s*=\s*\{\s*["'`]|cn\(\s*["'`]|["'`])([^"'`\n]*?)(["'`])/g,
    (whole, open, body, close) => {
      if (!/\b(ml-|mr-|pl-|pr-|left-|right-|text-left|text-right|border-l|border-r|rounded-l|rounded-r)/.test(body)) {
        return whole;
      }
      const rewritten = rewriteClasses(body);
      if (rewritten !== body) replacements++;
      return open + rewritten + close;
    },
  );
  if (next !== src) {
    touched++;
    if (WRITE) fs.writeFileSync(file, next);
    console.log(`${WRITE ? 'rewrote' : 'would rewrite'} ${path.relative(ROOT, file)}`);
  }
}

console.log(`\n${touched} file(s), ${replacements} class string(s) ${WRITE ? 'updated' : 'to update'}`);
if (!WRITE) console.log('run with --write to apply');
