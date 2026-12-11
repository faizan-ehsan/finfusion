import postgres from 'postgres';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';

export type Database<TSchema extends Record<string, unknown> = Record<string, never>> =
  PostgresJsDatabase<TSchema>;

export interface CreateDatabaseOptions {
  /** Postgres connection string (e.g. from DATABASE_URL). */
  url: string;
  /** Postgres schema this service owns (search_path), e.g. 'identity'. */
  schema?: string;
  /** Max pool connections (default 10). */
  max?: number;
  /** Drizzle logger (default: off). */
  logger?: boolean;
}

export interface DatabaseHandle<TSchema extends Record<string, unknown>> {
  db: Database<TSchema>;
  /** The raw postgres.js client (for migrations, raw SQL, LISTEN/NOTIFY). */
  client: postgres.Sql;
  /** Close the pool (call on graceful shutdown). */
  close: () => Promise<void>;
}

/**
 * Creates a Drizzle database bound to a service's own Postgres schema
 * (schema-per-service). postgres.js is pure-JS — no native build tools.
 */
export function createDatabase<TSchema extends Record<string, unknown>>(
  drizzleSchema: TSchema,
  options: CreateDatabaseOptions,
): DatabaseHandle<TSchema> {
  const client = postgres(options.url, {
    max: options.max ?? 10,
    ...(options.schema ? { connection: { search_path: options.schema } } : {}),
    onnotice: () => {},
  });
  const db = drizzle(client, { schema: drizzleSchema, logger: options.logger ?? false });
  return {
    db,
    client,
    close: async () => {
      await client.end({ timeout: 5 });
    },
  };
}
