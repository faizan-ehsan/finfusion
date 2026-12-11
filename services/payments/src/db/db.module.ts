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
import { loadPaymentsEnv } from '../config/env.js';
import { schema } from './schema.js';

export const DB = Symbol('PAYMENTS_DB');
export type PaymentsDb = DatabaseHandle<typeof schema>;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

@Global()
@Module({
  providers: [
    {
      provide: DB,
      useFactory: (): PaymentsDb => {
        const env = loadPaymentsEnv();
        return createDatabase(schema, { url: env.DATABASE_URL, schema: env.DB_SCHEMA });
      },
    },
    DatabaseHealthIndicator,
    {
      provide: HEALTH_INDICATORS,
      useFactory: (health: DatabaseHealthIndicator, handle: PaymentsDb) => {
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
  constructor(@Inject(DB) private readonly handle: PaymentsDb) {}

  async onModuleInit(): Promise<void> {
    const { DB_SCHEMA } = loadPaymentsEnv();
    const { applied } = await runMigrations(this.handle.client, DB_SCHEMA, migrationsDir);
    if (applied.length) this.logger.log(`Applied migrations: ${applied.join(', ')}`);
    else this.logger.log('Payments schema up to date.');
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }
}
