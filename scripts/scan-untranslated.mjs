/**
 * How much user-visible English is still hardcoded in the M04 screens?
 *
 * Not a proof of correctness — it is a measurement. It flags text nodes and
 * copy-bearing string props that are plain English rather than a `t()` call, so
 * "the screens are translated" can be checked instead of asserted.
 *
 * Covers **both surfaces**: the nineteen web screens from P4.10 and the nine
 * mobile screens from P4.11. The mobile half was added when the Dart i18n
 * mechanism landed, because the rule that makes a half-fix worth having — *every
 * new screen uses `t()` from the first line* — is only enforceable if somebody
 * can measure it, and it had been enforceable on one surface only.
 *
 * Deliberately noisy in one direction: it would rather flag something harmless
 * (a proper noun, a format mask) than miss a sentence.
 *
 * ## Why it prints how many files it read
 *
 * It used to end with `0 possible untranslated strings across 0 files`, where
 * the second zero counted files *with findings*. Correct, and unreadable: a
 * clean run and a run that scanned nothing look identical, and this repository
 * has already been bitten by a gate that passed by not looking. The scanned
 * count is now stated separately, and the script exits non-zero if it finds no
 * files at all — because "nothing to check" is a broken path, not good news.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Props whose value a user reads. Shared by both languages. */
const COPY_PROPS =
  /\b(title|body|label|hint|placeholder|description|confirmLabel|cancelLabel|aria-label|semanticLabel|tooltip|summary|emptyLabel|centreLabel)[:=]\s*["']([^"']{4,})["']/g;

const SURFACES = [
  {
    name: 'web (every page and component under src/app and src/components)',
    base: join(ROOT, 'apps', 'web'),
    ext: '.tsx',
    /*
     * The whole app, since the Phase 0–7 audit. The list this replaced named
     * the screens each phase had translated — and so could never see the ~30
     * pages and shared components from Phases 1–3 that predated i18n, nor the
     * shared pieces later phases reused without translating. A gate that
     * scans only what someone remembered to add is the gap it exists to find.
     */
    roots: ['src/app', 'src/components'],
    /** A JSX text node: `>Some words<`, at least two words. */
    text: /^\s{6,}([A-Z][A-Za-z',.!?—–-]*(?:\s+[A-Za-z0-9',.!?%—–-]+){1,}\.?)\s*$/,
    /** See `atLeast` below. 227 since the scan covers the whole app (135 before); a root going missing must not pass. */
    atLeast: 220,
  },
  {
    name: 'mobile (every screen, widget and helper under lib/)',
    base: join(ROOT, 'apps', 'mobile'),
    ext: '.dart',
    // Every screen, widget and shared helper — same reasoning as the web half.
    roots: ['lib/features', 'lib/widgets', 'lib/core'],
    /*
     * `Text('Some words')` and `Text("Some words")`.
     *
     * Narrower than the web rule on purpose: Dart source is full of string
     * literals that are not copy — route paths, provider keys, asset codes,
     * `switch` arms over server enums. Anchoring on the `Text(` constructor
     * catches what a user reads and leaves the rest alone.
     */
    text: /\bText\(\s*['"]([A-Z][A-Za-z0-9',.!?%—–\s-]{3,})['"]/,
    /** 120 since the scan covers all of lib/ (46 before); a root going missing must not pass. */
    atLeast: 110,
  },
];

/**
 * Why each surface declares a floor.
 *
 * A renamed or deleted root makes `walk()` return nothing for it, and the run
 * still ends `0 possible untranslated strings` — a green that means "looked at
 * less" rather than "found nothing". Mutation-testing this script caught exactly
 * that: removing one root took the scan from 38 files to 32 and the exit code
 * stayed 0.
 *
 * Same argument as `client-contracts.spec.ts` asserting `routes > 50` before it
 * compares anything. A gate has to prove it looked.
 */

function walk(dir, ext, out = []) {
  // A root may name a single shared file rather than a folder.
  if (dir.endsWith(ext)) {
    try {
      if (statSync(dir).isFile()) out.push(dir);
    } catch {
      /* missing: the floor below catches it */
    }
    return out;
  }
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) walk(full, ext, out);
    else if (e.endsWith(ext)) out.push(full);
  }
  return out;
}

/**
 * Text that is the same in every language, by design — each entry says why.
 *
 * Kept as exact strings, not patterns, so a new English sentence can never
 * hide behind an entry written for something else.
 */
const ALLOWED = new Set([
  // Format examples: an address or account number reads the same in Urdu.
  'placeholder: "you@example.com"',
  'placeholder: "yourname"',
  'placeholder: "PK24 HABB 0000 0012 3456 7890"',
  // The brand, a proper noun in both languages (the wordmark and its label).
  'aria-label: "FinFusion"',
  'FinFusion',
  'title: "FinFusion"',
  // Static `<head>` metadata, rendered on the server before the reader's
  // language is known; the page itself switches language on the client.
  'title: "FinFusion — One app. Every money move."',
  // A language's own name, which is always written in that language.
  'label: "اردو"',
  'English',
  // The card-art mock on the sign-in screens: printed on the pictured card.
  'F. USER',
]);

/**
 * Lower-case words that a ternary or template picks in code that is not copy:
 * theme names, HTTP methods, input types, ARIA values, button variants. Kept
 * short and exact, for the same reason `ALLOWED` is.
 */
const NOT_COPY = new Set([
  'light', 'dark', 'system',
  'text', 'password', 'email', 'number', 'tel',
  'true', 'false', 'page', 'step', 'location',
  'primary', 'outline', 'ghost', 'destructive', 'secondary',
  'asc', 'desc', 'ltr', 'rtl', 'polite', 'assertive', 'off',
  'auto', 'none', 'smooth', 'instant',
]);

let scanned = 0;
let total = 0;
let tooFew = false;

for (const surface of SURFACES) {
  const findings = [];
  const files = surface.roots.flatMap((r) => walk(join(surface.base, r), surface.ext));
  scanned += files.length;

  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');

    let inBlockComment = false;
    let inJsxComment = false;
    lines.forEach((line, i) => {
      const trimmed = line.trim();

      /*
       * Skip comments — the doc comments in these files are long and English on
       * purpose.
       *
       * `{/* … *\/}` needs its own state. Without it the scanner reported three
       * explanatory JSX comments as untranslated copy on its second run, which
       * is the shape of false positive that gets a tool ignored. A scanner is
       * only useful while its output is worth reading.
       */
      if (trimmed.startsWith('{/*')) inJsxComment = true;
      if (inJsxComment) {
        if (trimmed.includes('*/}')) inJsxComment = false;
        return;
      }
      if (trimmed.startsWith('/*')) inBlockComment = true;
      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        return;
      }
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('///')) return;
      if (trimmed.startsWith('import ') || trimmed.startsWith('export ')) return;
      // Class strings and token names are not copy.
      if (/className=/.test(line) && !/>[A-Z]/.test(line)) return;

      for (const m of line.matchAll(COPY_PROPS)) {
        // `label: '${t('remit.compare')}'` is translated — the quote that ends
        // the match is the one *inside* the interpolation, not the one that
        // ends the value. Flagging it produced `label: "${t("` in the output,
        // which is a scanner reporting its own parse and blaming the code.
        if (/\$\{|\bt\(/.test(m[2])) continue;
        // A dotted single token is a message key, not copy: `savings.oneMonth`,
        // `remit.deliveryWallet`. Module-level tables cannot call `useT()`, so
        // holding the key and translating at the call site is the *fix* for the
        // very thing this scanner looks for — flagging it would mean the tool
        // reports its own remedy as the fault.
        if (/^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+$/.test(m[2])) continue;
        // No letters at all — `placeholder="0.00"` — is a format mask, the same
        // in every language, not copy.
        if (!/\p{L}/u.test(m[2])) continue;
        // Nor is a URL or an @handle with no spaces — `placeholder="https://"`,
        // `placeholder="@ayesha"` show the *shape* of what to type, and an
        // address reads the same in Urdu as in English.
        if (/^(?:https?:\/\/|@)\S*$/.test(m[2])) continue;
        const text = `${m[1]}: "${m[2]}"`;
        if (!ALLOWED.has(text)) findings.push({ file, line: i + 1, text });
      }

      const text = surface.text.exec(line);
      if (text && !/[{}<>=]/.test(text[1]) && !ALLOWED.has(text[1].trim())) {
        findings.push({ file, line: i + 1, text: text[1] });
      }

      /*
       * Two shapes of copy the rules above cannot see, both found by the Phase
       * 0–7 screen sweep on the insights page in Urdu ("USD left 400.00",
       * "3 payments") — in a file this scanner had reported clean:
       *
       *   {m.count === 1 ? 'payment' : 'payments'}     a word chosen by a ternary
       *   `${fmt(b.remaining)} ${b.asset} left`         a word after an interpolation
       *
       * Lower-case words only, and no hyphen or slash, so class names
       * (`'bg-danger'`), routes and token names stay out of it.
       */
      if (surface.ext === '.tsx') {
        for (const m of line.matchAll(/\?\s*'([a-z]{3,}(?: [a-z]+)*)'\s*:\s*'([a-z]{3,}(?: [a-z]+)*)'/g)) {
          if (NOT_COPY.has(m[1]) && NOT_COPY.has(m[2])) continue;
          // A ternary that feeds an assignment, a prop or an object key picks a
          // *value* (`tone={late ? 'danger' : 'default'}`, `mode: x ? 'live' :
          // 'test'`), not copy. Only one rendered as a child is reported. `===`,
          // `!==`, `<=` and `>=` are comparisons, not assignments.
          const before = line.slice(0, m.index);
          if (/(^|[^=!<>])=(?!=)/.test(before) || /[\w'"\])]\s*:\s*[^?]*$/.test(before) || /\breturn\b/.test(before)) continue;
          // An argument to a call — `setState(ok ? 'pass' : 'fail')`, `api.x(k
          // === 'a' ? 'b' : 'c', …)` — is a value too; so is a line that is only
          // the ternary, which is the argument of a call opened on the line above.
          if (/\w\(([^()]|\([^()]*\))*$/.test(before) || /^\s*[\w.]+\(?['"\w.]*\)?\s*(===|!==)\s*['"]\w+['"]\s*$/.test(before)) continue;
          findings.push({ file, line: i + 1, text: `? '${m[1]}' : '${m[2]}'` });
        }
        for (const m of line.matchAll(/`[^`]*\$\{[^}]+\}\s+([a-z]{3,}(?: [a-z]+)*)`/g)) {
          if (NOT_COPY.has(m[1])) continue;
          findings.push({ file, line: i + 1, text: `\`… ${m[1]}\`` });
        }
      }
    });
  }

  const byFile = new Map();
  for (const f of findings) {
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }
  for (const [file, items] of [...byFile.entries()].sort()) {
    console.log(`\n${file.replace(ROOT, '.')}`);
    for (const it of items) console.log(`  ${String(it.line).padStart(4)}  ${it.text}`);
  }

  total += findings.length;
  console.log(
    `\n  ${surface.name}: ${findings.length} possible untranslated string(s) in ${files.length} file(s)`,
  );
  if (files.length < surface.atLeast) {
    console.error(
      `\n  Only ${files.length} file(s) under the ${surface.name} roots, expected at least ` +
        `${surface.atLeast}. A root has been renamed or removed — fix the paths in this ` +
        'script rather than accepting a smaller scan.\n',
    );
    tooFew = true;
  }
}

console.log(`\n${total} across ${scanned} files scanned\n`);
process.exit(total === 0 && !tooFew ? 0 : 1);
