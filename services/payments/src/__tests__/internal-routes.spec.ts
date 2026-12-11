import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * An internal service-to-service route must skip the rate limiter.
 *
 * ## The bug this exists for
 *
 * `POST /notifications/send` was `@Public()` with no `@SkipThrottle()`. Its only
 * caller is the payments outbox relay, which legitimately makes one request per
 * event — so the limiter, meant to stop strangers guessing passwords, was
 * counting a *service* against an anonymous allowance.
 *
 * The failure feeds itself, which is what made it hard to see. A 429 fails the
 * whole outbox row; the row retries; the retries add load; the batch of fifty
 * fills with poisoned rows, and every new event queues behind them. P4.8's live
 * walk reported it as "the round-up never arrived" — the payment was correct,
 * the round-up logic was correct, and its outbox row was simply never reached.
 *
 * Sweeping for the same shape found two more, one of them serious:
 * `POST /internal/ledger/entries`, where **every posting in the platform**
 * lands. A payout batch would have rate-limited money movement itself.
 *
 * ## Why a source scan
 *
 * The decorators are compile-time metadata and the failure only appears under
 * load, against a live limiter, after enough requests. No unit test would see
 * it and the integration suites do not go through the HTTP guard stack at all.
 * Where it *is* obvious is in the source: a handler that reads
 * `x-internal-key` is by definition not called by a person.
 *
 * Same approach as `money-units.spec.ts` and `template-keys.spec.ts` — read the
 * code that exists rather than require it to be reshaped for a test's benefit.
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

/**
 * Every handler in the repo, with the decorators attached to it.
 *
 * A "handler" is a method-decorator run ending in an HTTP verb. Splitting on the
 * verb rather than on the method name means a decorator belonging to the route
 * *above* cannot be miscounted as this one's — which matters, because the whole
 * question is which decorators apply to which route.
 */
interface Route {
  where: string;
  decorators: string;
  body: string;
}

function routes(): Route[] {
  const out: Route[] = [];

  for (const service of readdirSync(SERVICES)) {
    let files: string[];
    try {
      files = controllerFiles(join(SERVICES, service, 'src'));
    } catch {
      continue; // not a service, or no src
    }

    for (const file of files) {
      const name = file.split(/[\\/]/).pop()!;
      /*
       * Comments are stripped first, and that is not tidiness — it is the
       * gate's second bug.
       *
       * The doc comment explaining *why* the notification route carries
       * `@SkipThrottle()` contains the text `@SkipThrottle()`. Scanning the raw
       * source, the check matched the prose: deleting the real decorator left
       * the gate green, which was verified by doing exactly that.
       *
       * A gate that passes because of a comment describing the thing it is
       * looking for is worse than no gate, because it reports the opposite of
       * the truth. Replaced with spaces rather than removed so every offset
       * below still lines up with the original file.
       */
      const src = readFileSync(file, 'utf8').replace(
        /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
        (m) => m.replace(/[^\n]/g, ' '),
      );

      /*
       * Split on each HTTP-verb decorator, then take the decorator run as
       * everything from the previous verb up to the **method signature** — not
       * up to the verb.
       *
       * That distinction is the gate's own first bug. Nest applies method
       * decorators regardless of order, and `profile.controller.ts` writes
       * `@Public() @Get(...) @SkipThrottle()`. Reading only what preceded the
       * verb reported a correctly-configured route as an offender, which is the
       * sort of finding that gets a real gate switched off.
       */
      const verb = /@(Get|Post|Put|Patch|Delete)\(/g;
      const marks = [...src.matchAll(verb)].map((m) => m.index);

      /*
       * Class-level decorators apply to every route in the class, and the
       * gate's third bug was not seeing them. `@Public() @SkipThrottle()` on a
       * controller class is honoured at runtime — the JWT guard reads
       * `getAllAndOverride([handler, class])` and the throttler checks both —
       * but the scan attributed the class's run only to its *first* route (the
       * one whose run starts at the top of the file) and reported every other
       * route in the class as an offender. M06's acquirer and merchant-payment
       * controllers were the first internal controllers written that way.
       *
       * A class's run is everything from the end of the previous top-level
       * block (a `}` in column 0 — the last DTO class, helper or constant) to
       * the `class` keyword after its `@Controller(`.
       */
      const classes = [...src.matchAll(/@Controller\(/g)].map((m) => {
        const prevBlock = src.lastIndexOf('\n}', m.index);
        const classAt = src.indexOf('class ', m.index);
        return { at: classAt, decorators: src.slice(prevBlock === -1 ? 0 : prevBlock + 2, classAt) };
      });
      const classDecorators = (at: number) => classes.filter((c) => c.at < at).pop()?.decorators ?? '';
      // A handler signature: two-space indent, optional `async`, a name, then
      // `(` or `<`. Deliberately not matching a decorator, which starts with @.
      const signature = /\n {2}(?:async\s+)?[A-Za-z_$][\w$]*\s*[(<]/g;

      for (let i = 0; i < marks.length; i++) {
        const start = i === 0 ? 0 : marks[i - 1];
        const end = marks[i + 1] ?? src.length;

        signature.lastIndex = marks[i]!;
        const sig = signature.exec(src);
        const declAt = sig && sig.index < end ? sig.index : marks[i] + 40;

        out.push({
          where: `${service}/${name}`,
          decorators: `${classDecorators(marks[i])}\n${src.slice(start, declAt)}`,
          body: src.slice(marks[i], end),
        });
      }
    }
  }
  return out;
}

const all = routes();

/**
 * Routes that read the internal key but are deliberately still throttled.
 *
 * Empty, and it should stay that way. An entry here needs a reason why a
 * service-to-service caller should be rate-limited — not "it has never been a
 * problem", which is what was true of the notification route right up until it
 * was.
 */
const THROTTLED_ON_PURPOSE: Record<string, string> = {};

/**
 * A guard that rate-limits the route itself, so the global per-IP throttle is
 * replaced rather than removed.
 *
 * The merchant server API (M06) is the one case. It is `@Public()` to the JWT
 * guard — a merchant's backend has no user token — and skips the per-IP
 * throttle because server-to-server traffic arrives from a handful of
 * addresses at rates a per-IP limit meant for people would refuse. `ApiKeyGuard`
 * limits it instead: per key once authenticated, and per IP while failing to
 * authenticate, which is the flood an unauthenticated stranger could otherwise
 * send. The last test below checks the guard still does both, so this
 * exemption cannot outlive the thing that justifies it.
 */
const OWN_RATE_LIMITER = /@UseGuards\(ApiKeyGuard\)/;

describe('internal routes are not rate-limited', () => {
  it('found the routes to check', () => {
    // Without this, a changed path or decorator style would make the assertion
    // below pass by iterating nothing — the failure mode every scanning gate in
    // this repo has had to guard against at least once.
    expect(all.length, 'no controller routes found at all').toBeGreaterThan(40);
    expect(
      all.filter((r) => /x-internal-key/.test(r.body)).length,
      'no internal routes found — the scan is looking in the wrong place',
    ).toBeGreaterThan(8);
  });

  it('gives every internal route @SkipThrottle()', () => {
    const offenders = all
      .filter((r) => /x-internal-key/.test(r.body))
      .filter((r) => !/@SkipThrottle\(\)/.test(r.decorators))
      .map((r) => `${r.where}  ${/@(Get|Post|Put|Patch|Delete)\([^)]*\)/.exec(r.body)?.[0] ?? '?'}`)
      .filter((line) => !(line in THROTTLED_ON_PURPOSE));

    expect(
      offenders,
      'these routes are called by services, not people, and the rate limiter ' +
        'will start refusing them under load — a 429 here fails an outbox row, ' +
        'which retries, which starves every event behind it',
    ).toEqual([]);
  });

  it('gives every internal route @Public() as well, so the JWT guard is not the thing stopping it', () => {
    /*
     * The mirror of the check above, and it catches the opposite mistake: a
     * route guarded by the internal key but *not* marked public is unreachable
     * by the very caller it was written for, because the JWT guard rejects it
     * before the key is ever read. That fails immediately and loudly rather
     * than under load, but it costs nothing to assert both halves of the pair
     * in one place.
     */
    const unreachable = all
      .filter((r) => /x-internal-key/.test(r.body))
      .filter((r) => !/@Public\(\)/.test(r.decorators))
      .map((r) => r.where);

    expect(unreachable, 'internal routes behind the JWT guard').toEqual([]);
  });

  it('keeps the throttle on routes that are genuinely public', () => {
    /*
     * The check that stops the fix above from becoming "put @SkipThrottle
     * everywhere". A `@Public()` route with no internal key is reachable by
     * anybody on the internet — login, signup, guest checkout, tag
     * availability — and those are exactly the ones the limiter exists for.
     *
     * Without this, the obvious way to make the previous test pass is also the
     * way to remove every rate limit in the platform.
     */
    const unprotected = all
      .filter((r) => /@Public\(\)/.test(r.decorators))
      .filter((r) => !/x-internal-key/.test(r.body))
      .filter((r) => !OWN_RATE_LIMITER.test(r.decorators))
      .filter((r) => /@SkipThrottle\(\)/.test(r.decorators))
      .map((r) => `${r.where}  ${/@(Get|Post|Put|Patch|Delete)\([^)]*\)/.exec(r.body)?.[0] ?? '?'}`);

    expect(
      unprotected,
      'a route anybody can reach had its rate limit removed',
    ).toEqual([]);
  });

  it('sees class-level decorators, on every route of the class', () => {
    // The regression the class-run fix exists for: every acquirer route is an
    // internal route whose @Public() and @SkipThrottle() sit on the class.
    const acquirer = all.filter((r) => r.where === 'card-issuing/acquirer.controller.ts');
    expect(acquirer.length, 'the acquirer controller moved — update this check').toBeGreaterThan(5);
    for (const r of acquirer) {
      expect(r.decorators).toMatch(/@SkipThrottle\(\)/);
      expect(r.decorators).toMatch(/@Public\(\)/);
    }
  });

  it('only exempts a guard that really rate-limits, per key and per failing IP', () => {
    const guard = readFileSync(
      join(SERVICES, 'merchant', 'src', 'api-keys', 'api-key.guard.ts'),
      'utf8',
    );
    expect(guard, 'ApiKeyGuard no longer limits per key').toMatch(/RATE_LIMIT_PER_MINUTE/);
    expect(guard, 'ApiKeyGuard no longer limits failed attempts per IP').toMatch(/FAILED_AUTH_PER_MINUTE_PER_IP/);
    expect(
      all.some((r) => OWN_RATE_LIMITER.test(r.decorators)),
      'no route uses ApiKeyGuard — the exemption is dead and should go',
    ).toBe(true);
  });
});
