import {
  Global,
  Module,
  Logger,
  type OnModuleInit,
  type OnModuleDestroy,
  Inject,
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
import { loadAuthEnv } from '../config/env.js';
import { schema } from './schema.js';

export const DB = Symbol('AUTH_DB');
export type AuthDb = DatabaseHandle<typeof schema>;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

@Global()
@Module({
  providers: [
    {
      provide: DB,
      useFactory: (): AuthDb => {
        const env = loadAuthEnv();
        return createDatabase(schema, { url: env.DATABASE_URL, schema: env.DB_SCHEMA });
      },
    },
    DatabaseHealthIndicator,
    {
      // Contribute a DB readiness indicator to the platform health controller.
      provide: HEALTH_INDICATORS,
      useFactory: (health: DatabaseHealthIndicator, handle: AuthDb) => {
        health.setClient(handle.client);
        return [() => health.pingCheck('database')];
      },
      inject: [DatabaseHealthIndicator, DB],
    },
  ],
  // HEALTH_INDICATORS exported, or the readiness probe checks nothing — see
  // services/card-issuing/src/db/db.module.ts for the full note (P5.10).
  exports: [DB, DatabaseHealthIndicator, HEALTH_INDICATORS],
})
export class DbModule implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbModule.name);

  constructor(@Inject(DB) private readonly handle: AuthDb) {}

  async onModuleInit(): Promise<void> {
    const { DB_SCHEMA } = loadAuthEnv();
    const { applied } = await runMigrations(this.handle.client, DB_SCHEMA, migrationsDir);
    if (applied.length) this.logger.log(`Applied migrations: ${applied.join(', ')}`);
    else this.logger.log('Database schema up to date.');
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }
}
