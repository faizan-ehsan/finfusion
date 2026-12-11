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
import { loadEngagementEnv } from '../config/env.js';
import { schema } from './schema.js';

export const DB = Symbol('ENGAGEMENT_DB');
export type EngagementDb = DatabaseHandle<typeof schema>;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

@Global()
@Module({
  providers: [
    {
      provide: DB,
      useFactory: (): EngagementDb => {
        const env = loadEngagementEnv();
        return createDatabase(schema, { url: env.DATABASE_URL, schema: env.DB_SCHEMA });
      },
    },
    DatabaseHealthIndicator,
    {
      provide: HEALTH_INDICATORS,
      useFactory: (health: DatabaseHealthIndicator, handle: EngagementDb) => {
        health.setClient(handle.client);
        return [() => health.pingCheck('database')];
      },
      inject: [DatabaseHealthIndicator, DB],
    },
  ],
  // HEALTH_INDICATORS exported, or `/health/ready` checks nothing and always
  // says ready — the state of every service until P5.10 (see card-issuing).
  exports: [DB, DatabaseHealthIndicator, HEALTH_INDICATORS],
})
export class DbModule implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbModule.name);
  constructor(@Inject(DB) private readonly handle: EngagementDb) {}

  async onModuleInit(): Promise<void> {
    const { DB_SCHEMA } = loadEngagementEnv();
    const { applied } = await runMigrations(this.handle.client, DB_SCHEMA, migrationsDir);
    if (applied.length) this.logger.log(`Applied migrations: ${applied.join(', ')}`);
    else this.logger.log('Engagement schema up to date.');
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }
}
