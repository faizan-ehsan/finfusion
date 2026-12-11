import { describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs gate script with no type declarations.
import { checkClientContracts } from '../../../../../scripts/verify-client-contracts.mjs';

/**
 * The client's request bodies against the services' DTOs.
 *
 * ## Why this is a spec and not only a script
 *
 * `scripts/verify-client-contracts.mjs` can be run by hand. Running it by hand
 * is what did not happen: P4.10 shipped a commit with green typecheck, green
 * lint and green tests in which **three request bodies could not have
 * succeeded** —
 *
 * - `autopay.create` sent `cap` where `CreateAutopayDto` requires `maxAmount`,
 * - `payouts.approve` sent `{}` where `ApproveBatchDto` requires `decision`,
 * - `remit.create` sent a `bankName` the DTO has no field for.
 *
 * Each was invisible because the client hand-declares its own body types, so
 * TypeScript compared every shape against itself and agreed. Putting the check
 * behind `pnpm test` is the difference between a gate and a good intention.
 *
 * The same reasoning as `list-envelope.spec.ts` and `internal-routes.spec.ts`,
 * which scan source for the same reason and live in the same place for it.
 */

describe('web client ↔ service DTOs', () => {
  const result = checkClientContracts() as {
    routes: number;
    calls: number;
    checked: number;
    problems: string[];
  };

  it('actually compared something', () => {
    /*
     * Asserted first and separately, because the way a scanning gate fails
     * silently is by matching nothing and reporting success. Both prior
     * scanning gates in this repo had exactly that defect before they were
     * mutation-tested — one read only the decorators above the HTTP verb, the
     * other matched a string inside its own comment.
     *
     * The floor is deliberately a real number rather than `> 0`: a matcher that
     * degrades to finding one route would otherwise still pass.
     */
    expect(result.routes, 'no controller routes were parsed').toBeGreaterThan(50);
    expect(result.calls, 'no client calls were parsed').toBeGreaterThan(20);
    expect(result.checked, 'no client call matched a route').toBeGreaterThan(20);
  });

  it('sends only fields the DTO accepts, and every field it requires', () => {
    expect(result.problems).toEqual([]);
  });
});
