import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import {
  closePaymentsDb,
  paymentsDb,
  type PaymentsDb,
} from '../../__tests__/integration/harness.js';

/**
 * The list of receipt subject kinds lives in two places. They must agree.
 *
 * ## Why this exists
 *
 * `ReceiptsService.request()` declares a TypeScript union of what can have a
 * receipt; `receipts_subject_kind_check` declares the same list in SQL. Adding
 * a kind to one and not the other type-checks, passes every unit and
 * integration test, and then fails at runtime on the first real movement —
 * inside the outbox relay, which retries the doomed insert until it
 * dead-letters.
 *
 * That has now happened three times: bills (fixed in 0011), top-ups and
 * donations (0014), and remittances (0016). Three times is a pattern rather
 * than three mistakes, and the honest response is a gate rather than more care.
 *
 * ## Why it reads the source rather than importing the type
 *
 * A TypeScript union is erased at runtime — there is nothing to import and
 * compare. Reading the declaration is the only way to see the list the compiler
 * enforces, so that is what this does, with a sanity check that the parse found
 * something before the comparison can pass by matching two empty sets.
 */

let db: PaymentsDb;

beforeAll(async () => {
  db = await paymentsDb();
}, 60_000);

afterAll(async () => {
  await closePaymentsDb();
});

/** The union declared on `ReceiptsService.request()`'s first parameter. */
function kindsFromSource(): string[] {
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'receipts.service.ts');
  const src = readFileSync(file, 'utf8');
  const decl = /subjectKind\s*:\s*([\s\S]*?),\s*\n\s*subjectId/.exec(src);
  if (!decl) throw new Error('could not find the subjectKind union in receipts.service.ts');
  return [...decl[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

/** The values allowed by `receipts_subject_kind_check`. */
async function kindsFromDatabase(): Promise<string[]> {
  const rows = await db.db.execute<{ def: string }>(sql`
    SELECT pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'payments'
       AND t.relname = 'receipts'
       AND c.conname = 'receipts_subject_kind_check'
  `);
  const def = rows[0]?.def;
  if (!def) throw new Error('receipts_subject_kind_check is missing from the database');
  return [...def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

describe('receipt subject kinds agree between the code and the database', () => {
  it('found both lists, so the comparison cannot pass vacuously', async () => {
    const code = kindsFromSource();
    const database = await kindsFromDatabase();
    expect(code.length, 'parsed no kinds from receipts.service.ts').toBeGreaterThan(3);
    expect(database.length, 'parsed no kinds from the check constraint').toBeGreaterThan(3);
    // A kind everybody has had since M03 — if this is absent the parse is wrong,
    // not the schema.
    expect(code).toContain('payment');
    expect(database).toContain('payment');
  });

  it('allows in the database exactly what the service is typed to write', async () => {
    const code = [...kindsFromSource()].sort();
    const database = [...(await kindsFromDatabase())].sort();

    // Stated as one equality rather than two subset checks, because both
    // directions are real bugs and they fail differently. A kind in the code
    // but not the database is a runtime insert failure inside a retrying
    // relay. A kind in the database but not the code is a row nothing will
    // ever write and no renderer knows how to draw.
    expect(
      database,
      'the TypeScript union and receipts_subject_kind_check have drifted — ' +
        'widen whichever is behind, in a migration',
    ).toEqual(code);
  });

  it('accepts a remittance, which is what 0016 was for', async () => {
    /*
     * The specific case, so the general check above cannot be satisfied by both
     * lists being wrong in the same way.
     *
     * Written inside a transaction that is rolled back, and the reason is a bug
     * this test caused.
     *
     * The first version simply inserted a `pending` row. This suite shares the
     * live database, so the running receipt worker picked it up, could not find
     * an activity for a subject id that had never been a real remittance, and
     * marked the receipt permanently `failed` after five attempts. Two of those
     * are still in the dev database — exactly the hazard `docs/known-gaps.md`
     * describes, produced by a test written to check a constraint.
     *
     * The second version tried `ready` instead, which tripped
     * `receipts_ready_has_key` — a receipt that claims to be ready with no
     * stored file is its own kind of lie, and the schema says so. That was the
     * right refusal and the wrong fix.
     *
     * A rolled-back transaction is the honest one: the constraint is evaluated
     * on INSERT, so the assertion is proved, and nothing is ever committed for a
     * worker to find.
     */
    const id = randomUUID();
    const rollback = new Error('rollback');
    let inserted = false;

    await expect(
      db.db
        .transaction(async (tx) => {
          await tx.execute(sql`
            INSERT INTO payments.receipts (subject_kind, subject_id, user_id, status)
            VALUES ('remittance', ${id}::uuid, gen_random_uuid(), 'pending')
          `);
          inserted = true;
          // Thrown to roll back. The constraint is checked on INSERT, so the
          // statement above has already proved what this test claims — and
          // nothing is committed, so no worker ever sees the row.
          throw rollback;
        })
        .catch((e) => {
          if (e !== rollback) throw e;
        }),
    ).resolves.toBeUndefined();

    expect(inserted, 'the insert was refused').toBe(true);

    // And prove the rollback: a committed row here would be the litter this
    // test was rewritten to stop leaving.
    const left = await db.db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM payments.receipts WHERE subject_id = ${id}::uuid`,
    );
    expect(left[0].n).toBe('0');
  });

  it('still refuses a kind nobody has declared', async () => {
    // The complement: if the constraint were dropped rather than widened,
    // every test above would pass and the guarantee would be gone. No cleanup
    // needed here — the whole point is that the row never lands.
    await expect(
      db.db.execute(sql`
        INSERT INTO payments.receipts (subject_kind, subject_id, user_id, status)
        VALUES ('not_a_kind', gen_random_uuid(), gen_random_uuid(), 'pending')
      `),
    ).rejects.toThrow();
  });
});
