import { randomUUID } from 'node:crypto';
import { Registry, type MetricsService } from '@finfusion/platform';
import { createDatabase, type DatabaseHandle } from '@finfusion/persistence';
import { schema } from '../../db/schema.js';
import { LedgerService } from '../../ledger/ledger.service.js';
import { LedgerEventsService } from '../../ledger/ledger-events.service.js';
import { InvariantService } from '../../ledger/invariant.service.js';
import { MoneyMetrics } from '../../ledger/money.metrics.js';
import { WalletService } from '../../wallets/wallet.service.js';
import { AssetsService } from '../../assets/assets.service.js';
import { FxService } from '../../fx/fx.service.js';
import { FxCache } from '../../fx/fx.cache.js';
import { FxJobsService } from '../../fx/fx.jobs.js';
import { FundingService } from '../../funding/funding.service.js';
import { OutboxRelay } from '../../events/outbox.relay.js';

/**
 * Integration harness for the money services.
 *
 * These tests run against a **real Postgres** rather than mocks, on purpose:
 * every property that matters here — per-asset balance, append-only postings,
 * advisory-lock serialization, idempotent replay, overdraft refusal — is
 * enforced *by the database*, so a mocked DB would test nothing but my own
 * stubs. The services are instantiated directly instead of through a Nest
 * container, which keeps the tests fast and makes dependencies explicit.
 *
 * Isolation: every test creates its own user id (a fresh UUID), so tests never
 * see each other's money and can run in any order without truncating tables.
 */
export type MoneyDb = DatabaseHandle<typeof schema>;

export interface Harness {
  db: MoneyDb;
  ledger: LedgerService;
  wallets: WalletService;
  assets: AssetsService;
  fx: FxService;
  fxJobs: FxJobsService;
  funding: FundingService;
  invariant: InvariantService;
  relay: OutboxRelay;
  events: LedgerEventsService;
  metrics: MoneyMetrics;
  cache: FxCache;
  close: () => Promise<void>;
}

/**
 * Minimal MetricsService stand-in: a fresh registry per harness so counters
 * from one run can't leak into another. Nothing else on MetricsService is used
 * by the money metrics.
 */
function metricsStub() {
  return { registry: new Registry() } as unknown as MetricsService;
}

export function newUserId(): string {
  return randomUUID();
}

let shared: Harness | null = null;

/**
 * One connection pool for the whole suite. Building a fresh pool per file makes
 * Postgres refuse connections long before the tests finish.
 */
export async function harness(): Promise<Harness> {
  if (shared) return shared;

  const url =
    process.env.DATABASE_URL ??
    'postgres://finfusion:finfusion@localhost:5433/finfusion';
  const db = createDatabase(schema, { url, schema: 'money' });

  const metrics = new MoneyMetrics(metricsStub());
  const events = new LedgerEventsService();
  const ledger = new LedgerService(db, metrics, events);
  /*
   * `InvariantService` takes the database handle as its third argument and this
   * call passed two, so `this.handle` was `undefined` in every money
   * integration test — the same wrong-arity bug the payments service hit three
   * times, and invisible for the same reason: `__tests__` was excluded from
   * typecheck. Both services now typecheck their specs (see
   * `tsconfig.typecheck.json`), which is what surfaced this.
   */
  const invariant = new InvariantService(ledger, metrics, db);
  // `WalletService` takes only the handle.
  const wallets = new WalletService(db);
  const assetsSvc = new AssetsService(db);
  const cache = new FxCache();
  const fx = new FxService(db, ledger, metrics, cache);
  const fxJobs = new FxJobsService(db, fx, metrics);
  const funding = new FundingService(db, ledger, metrics);
  const relay = new OutboxRelay(db, metricsStub());

  // The catalogue must exist before anything can be denominated in an asset.
  await assetsSvc.onModuleInit();

  shared = {
    db,
    ledger,
    wallets,
    assets: assetsSvc,
    fx,
    fxJobs,
    funding,
    invariant,
    relay,
    events,
    metrics,
    cache,
    close: async () => {
      cache.onModuleDestroy();
      relay.onModuleDestroy();
      await db.close();
      shared = null;
    },
  };
  return shared;
}
