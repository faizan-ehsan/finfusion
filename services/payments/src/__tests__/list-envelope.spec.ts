import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Every list response carries `{ data, meta }`, and `meta.hasMore` is never a
 * guess.
 *
 * ## The gap this exists for
 *
 * Doc 12 §4 says it in one line — "List responses always `{ data: [], meta: {} }`"
 * — and `@finfusion/dto` has shipped `wholeList` for it since M02. Twenty-nine
 * endpoints across fourteen controllers returned a bare `{ data }` anyway.
 *
 * Nothing caught it because the only check that looks — `verify-api-standards.js`
 * — tested four M02 paths and was not in `verify-all.ps1`, so it had not run in
 * months. A gate that passes by not looking is worse than no gate: it reports
 * conformance it never measured. Both are fixed; this is the half that runs on
 * every commit.
 *
 * ## Two ways to be wrong, and the second is worse
 *
 * Missing `meta` is a client that cannot tell a complete list from a truncated
 * one. **Wrong** `meta` is a client that is told a truncated list is complete —
 * it stops paging and shows part of somebody's payment history as all of it.
 *
 * `wholeList` asserts `hasMore: false`, which is a *statement of fact* about a
 * complete collection and a lie on anything capped by a client `?limit=`. So
 * this file checks both: that every list has an envelope, and that the honest
 * helper was used for capped ones.
 */

const SERVICES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function controllerFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue;
      controllerFiles(full, found);
    } else if (name.endsWith('.controller.ts')) {
      found.push(full);
    }
  }
  return found;
}

interface Handler {
  where: string;
  /** Source of the handler body, comments stripped. */
  body: string;
}

function handlers(): Handler[] {
  const out: Handler[] = [];

  for (const service of readdirSync(SERVICES)) {
    let files: string[];
    try {
      files = controllerFiles(join(SERVICES, service, 'src'));
    } catch {
      continue;
    }

    for (const file of files) {
      const name = file.split(/[\\/]/).pop()!;
      /*
       * Comments blanked before scanning, and the blanks keep the offsets.
       *
       * The internal-routes gate learned this the hard way: it matched the
       * decorator name inside the comment explaining why the decorator was
       * needed, so deleting the real one left the gate green. Any scan of
       * source in this repo strips comments first.
       */
      const src = readFileSync(file, 'utf8').replace(
        /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
        (m) => m.replace(/[^\n]/g, ' '),
      );

      const verb = /@(Get|Post|Put|Patch|Delete)\(/g;
      const marks = [...src.matchAll(verb)].map((m) => m.index);
      for (let i = 0; i < marks.length; i++) {
        out.push({
          where: `${service}/${name}`,
          body: src.slice(marks[i], marks[i + 1] ?? src.length),
        });
      }
    }
  }
  return out;
}

const all = handlers();

/**
 * Routes that answer with `{ data }` and no `meta`, correctly.
 *
 * The bar is that the value is **not a list**. Doc 12's envelope describes an
 * ordered collection a client might page through; `nextCursor` and `hasMore`
 * mean nothing over a keyed lookup, where the caller supplied the keys and
 * already knows how many there are.
 */
const NOT_A_LIST: Record<string, string> = {
  'internal/profile/resolve-many':
    'Returns a map keyed by the handle that was asked for, so a caller can tell ' +
    'which answer belongs to which question. Array position would be a fragile ' +
    'way to say that.',
  'internal/profile/display-names': 'A map keyed by user id, as above.',
  'internal/profile/tags': 'A map keyed by user id, as above.',
};

describe('list responses carry the standard envelope', () => {
  it('found the handlers to check', () => {
    // Without this the assertions below pass by iterating nothing — the failure
    // every scanning gate in this repo has had at least once.
    expect(all.length, 'no controller handlers found at all').toBeGreaterThan(80);
    expect(
      all.filter((h) => /wholeList\(|limitedList\(|toPage\(/.test(h.body)).length,
      'no enveloped lists found — the scan is looking in the wrong place',
    ).toBeGreaterThan(20);
  });

  it('never returns a bare { data: … }', () => {
    const bare = all
      .filter((h) => /return\s*\{\s*data:/.test(h.body))
      .filter((h) => !Object.keys(NOT_A_LIST).some((route) => h.body.includes(route)))
      .map((h) => `${h.where}  ${/@(Get|Post|Put|Patch|Delete)\([^)]*\)/.exec(h.body)?.[0] ?? '?'}`);

    expect(
      bare,
      'doc 12 §4: "List responses always { data: [], meta: {} }". Use wholeList ' +
        'for a complete collection, limitedList for one capped by ?limit=, or ' +
        'toPage for real cursor pagination',
    ).toEqual([]);
  });

  it('never claims a ?limit=-capped list is complete', () => {
    /*
     * The sharp one. `wholeList` says `hasMore: false`, which is true of a
     * complete collection and false of anything a client truncated — and a
     * client believing it has everything is worse than one that cannot tell.
     *
     * Six routes were introduced with exactly this mistake during the sweep
     * that added the envelopes, and two more (`recents`, `favorites`) had it
     * already. `limitedList` over-fetches by one and measures the flag instead.
     */
    const lying = all
      .filter((h) => /wholeList\(/.test(h.body))
      .filter((h) => /\blimit\b|\boffset\b/.test(h.body))
      .map((h) => `${h.where}  ${/@(Get|Post|Put|Patch|Delete)\([^)]*\)/.exec(h.body)?.[0] ?? '?'}`);

    expect(
      lying,
      'wholeList asserts the list is complete. On a route that takes ?limit= ' +
        'that is a lie a client acts on — use limitedList, which measures hasMore',
    ).toEqual([]);
  });

  it('keeps every exclusion earning its place', () => {
    // A stale exclusion is how a real gap hides: the route is renamed, the
    // entry stops matching anything, and the reason stops being read.
    const bodies = all.map((h) => h.body).join('\n');
    for (const route of Object.keys(NOT_A_LIST)) {
      expect(bodies, `${route} is excluded but no longer exists`).toContain(route);
    }
  });
});
