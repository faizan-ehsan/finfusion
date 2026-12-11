import {
  Global,
  Module,
  Logger,
  Inject,
  type OnModuleInit,
  type OnModuleDestroy,
} from '@nestjs/common';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createDatabase,
  runMigrations,
  DatabaseHealthIndicator,
  type DatabaseHandle,
} from '@finfusion/persistence';
import { HEALTH_INDICATORS } from '@finfusion/platform';
import { loadCardEnv } from '../config/env.js';
import { schema } from './schema.js';

export const DB = Symbol('CARD_DB');
export type CardDb = DatabaseHandle<typeof schema>;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

@Global()
@Module({
  providers: [
    {
      provide: DB,
      useFactory: (): CardDb => {
        const env = loadCardEnv();
        return createDatabase(schema, { url: env.DATABASE_URL, schema: env.DB_SCHEMA });
      },
    },
    DatabaseHealthIndicator,
    {
      provide: HEALTH_INDICATORS,
      useFactory: (health: DatabaseHealthIndicator, handle: CardDb) => {
        health.setClient(handle.client);
        return [() => health.pingCheck('database')];
      },
      inject: [DatabaseHealthIndicator, DB],
    },
  ],
  // `HEALTH_INDICATORS` must be exported. `@Global()` exposes only what a module
  // exports, and the health controller injects the token `@Optional()` with a
  // `[]` default — so an unexported indicator is not an error, it is a readiness
  // probe that checks nothing and always says ready. That was the state of all
  // seven services from Phase 0 until P5.10; `scripts/verify-health.mjs` now
  // fails if `/health/ready` does not report the database.
  exports: [DB, DatabaseHealthIndicator, HEALTH_INDICATORS],
})
export class DbModule implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbModule.name);
  constructor(@Inject(DB) private readonly handle: CardDb) {}

  async onModuleInit(): Promise<void> {
    const { DB_SCHEMA } = loadCardEnv();
    const { applied } = await runMigrations(this.handle.client, DB_SCHEMA, migrationsDir);
    if (applied.length) this.logger.log(`Applied migrations: ${applied.join(', ')}`);
    else this.logger.log('Cards schema up to date.');
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }
}
