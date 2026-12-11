import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { withBlockingAdvisoryLock } from './advisory-lock.js';

/**
 * Minimal, dependency-light SQL migration runner. Applies every `*.sql` file in
 * `migrationsDir` (sorted by filename) that hasn't run yet, inside the given
 * schema, tracking applied files in `<schema>._migrations`. Each file runs in a
 * transaction. Safe to call on every boot (idempotent).
 */
export async function runMigrations(
  client: postgres.Sql,
  schema: string,
  migrationsDir: string,
): Promise<{ applied: string[] }> {
  if (!existsSync(migrationsDir)) return { applied: [] };

  await client.unsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}";`);

  // Serialize concurrent runners on the same schema (multiple services may
  // share a schema, e.g. "identity") to avoid CREATE-TABLE / pg_type races.
  //
  // On one reserved connection. The lock used to be taken and released with two
  // separate pool calls, which could land on different connections — the unlock
  // then failed silently and the lock stayed with an idle connection for the
  // life of the process. See `advisory-lock.ts`.
  return withBlockingAdvisoryLock(client, `finfusion:migrate:${schema}`, async () => {
    await client.unsafe(
      `CREATE TABLE IF NOT EXISTS "${schema}"."_migrations" (
         name text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       );`,
    );

    const done = new Set(
      (await client.unsafe(`SELECT name FROM "${schema}"."_migrations";`)).map(
        (r: Record<string, unknown>) => r.name as string,
      ),
    );

    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const applied: string[] = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      await client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${schema}";`);
        await tx.unsafe(sql);
        await tx.unsafe(`INSERT INTO "${schema}"."_migrations"(name) VALUES ($1);`, [file]);
      });
      applied.push(file);
    }
    return { applied };
  });
}
