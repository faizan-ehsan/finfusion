import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRoutes } from '../routes.js';

/**
 * Every public path a service exposes must be reachable through this gateway.
 *
 * ## Why this exists
 *
 * P4.3 built `GET /billers`, `POST /bills/fetch`, `POST /bills/:id/pay` and
 * `GET /bills/history`, with 39 tests, all green. None of them went through the
 * gateway, and the gateway had no `/bills` prefix — so the endpoints existed,
 * worked, were tested, and could not be reached by the web app or the phone.
 * Nothing said so, because a service's own tests call the service directly.
 *
 * The failure would have surfaced in P4.10 as "the bills screen 404s", three
 * chunks after the cause, which is the expensive place to find it.
 *
 * So this reads the controllers and compares. It is deliberately crude — a
 * regex over decorators, not a Nest bootstrap — because it has to run without
 * starting anything, and a missing prefix is a coarse enough failure that a
 * coarse check catches it.
 */

const SERVICES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Path segments deliberately **not** exposed at the edge. Each needs a reason.
 *
 * `internal/*` is excluded by rule rather than by listing: those routes check a
 * shared key meant for service-to-service calls, and proxying them from the
 * public edge would make that key the only thing standing between the internet
 * and the ledger's posting endpoint.
 */
const NOT_PUBLIC: Record<string, string> = {
  health: 'Per-service liveness, scraped inside the network. Not a user-facing API.',
};
// `metrics` is not listed because no deployed service declares it in a
// controller file — `PlatformModule` mounts it — so this check cannot see it and
// an entry here would be unverifiable. If a service ever adds
// `@Controller('metrics')`, the routing test below will flag it and whoever
// added it can decide; that is the right moment to make the call, not now.

/** Services that are not deployed and so have nothing to route. */
const NOT_DEPLOYED = new Set(['platform-service-template', 'api-gateway']);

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
 * The first path segment of every route a controller file declares.
 *
 * Nest composes a route from the `@Controller` prefix and the method decorator.
 * When the prefix is empty — which `BillsController` and the profile controllers
 * do — the segment lives on the method instead, so both shapes are read.
 */
function segmentsIn(source: string): Set<string> {
  const prefixes = [...source.matchAll(/@Controller\(\s*'([^']*)'\s*\)/g)]
    .map((m) => m[1])
    .filter(Boolean);

  const first = (p: string) => p.replace(/^\/+/, '').split('/')[0] ?? '';

  if (prefixes.length) return new Set(prefixes.map(first).filter(Boolean));

  // No prefix anywhere in the file: the segment is on each method.
  const methods = [...source.matchAll(/@(?:Get|Post|Put|Patch|Delete)\(\s*'([^']*)'\s*\)/g)]
    .map((m) => m[1])
    .filter(Boolean);
  return new Set(methods.map(first).filter(Boolean));
}

function declaredSegments(): Map<string, string[]> {
  const byService = new Map<string, string[]>();
  for (const service of readdirSync(SERVICES)) {
    if (NOT_DEPLOYED.has(service)) continue;
    const src = join(SERVICES, service, 'src');
    let files: string[];
    try {
      files = controllerFiles(src);
    } catch {
      continue; // not a service directory
    }
    const segs = new Set<string>();
    for (const f of files) for (const s of segmentsIn(readFileSync(f, 'utf8'))) segs.add(s);
    if (segs.size) byService.set(service, [...segs]);
  }
  return byService;
}

/**
 * The gateway's prefixes reduced to first path segments, so both sides of every
 * comparison below are the same kind of thing.
 *
 * `/api/v1/admin/kyc` becomes `admin`, and `/ws/notifications` is dropped: it is
 * a socket upstream, not an HTTP controller, and comparing it to `@Controller`
 * decorators is a category error. (The first version of this file compared full
 * prefixes to bare segments and reported both of those as orphans — the test
 * failing on its own bugs before it could report the real one.)
 */
const routed = new Set(
  buildRoutes({})
    .filter((r) => !r.ws)
    .map((r) => r.prefix.replace(/^\/api\/v1\//, '').split('/')[0])
    .filter(Boolean),
);
const declared = declaredSegments();

describe('gateway routing covers every public endpoint', () => {
  it('found controllers to check', () => {
    // Without this, a broken path resolution would make every assertion below
    // pass by iterating nothing.
    expect(declared.size, 'no services with controllers found').toBeGreaterThan(3);
    expect([...declared.values()].flat().length).toBeGreaterThan(10);
  });

  it('routes every segment a deployed service exposes', () => {
    const missing: string[] = [];
    for (const [service, segs] of declared) {
      for (const seg of segs) {
        if (seg === 'internal' || seg in NOT_PUBLIC || routed.has(seg)) continue;
        missing.push(`${service}: /api/v1/${seg}`);
      }
    }
    expect(
      missing,
      'these endpoints exist but nothing outside their service can reach them — ' +
        'add a prefix to routes.ts, or a reason to NOT_PUBLIC',
    ).toEqual([]);
  });

  it('routes nothing that no service serves', () => {
    // The other direction: a prefix left behind after a controller moves is a
    // path that proxies to a 404 and looks like the service is down.
    const served = new Set([...declared.values()].flat());
    const orphans = [...routed].filter((p) => !served.has(p));
    expect(orphans, 'gateway prefixes with no controller behind them').toEqual([]);
  });

  it('never proxies an internal route from the public edge', () => {
    // Stated as its own assertion because it is a security property, not a
    // routing convenience: those endpoints check a shared service key, and the
    // ledger's posting endpoint is one of them.
    expect([...routed].filter((p) => p.startsWith('internal'))).toEqual([]);
  });

  it('keeps every NOT_PUBLIC entry earning its place', () => {
    const served = new Set([...declared.values()].flat());
    for (const seg of Object.keys(NOT_PUBLIC)) {
      expect(served, `NOT_PUBLIC lists "${seg}", which no service serves`).toContain(seg);
    }
  });
});
