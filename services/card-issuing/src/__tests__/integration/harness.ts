import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry, type MetricsService } from '@finfusion/platform';
import { createDatabase, runMigrations, type DatabaseHandle } from '@finfusion/persistence';
import { schema } from '../../db/schema.js';
import { CardMetrics } from '../../metrics/card.metrics.js';

/**
 * Integration harness for the card-issuing service.
 *
 * Deliberately the same shape as `services/payments/src/__tests__/integration/harness.ts`,
 * for the reasons that file sets out and one more of its own.
 *
 * **Real Postgres.** Everything this service guarantees is enforced by the
 * database: `auth_hold_matches_status` is what makes "3DS before the hold" an
 * invariant rather than an ordering somebody has to remember,
 * `assert_returns_within_capture()` is a trigger because two individually valid
 * endpoints can be jointly wrong, and `card_events_append_only()` is what makes
 * the audit trail an audit trail. A mocked database would test the mock and
 * leave every one of those unproven.
 *
 * **A real HTTP stand-in for money, not a stubbed class.** `MoneyClient` holds
 * the parts most likely to break in production — header wiring, the 422 → 402
 * translation that turns an overdraft into a decline rather than a 500, BigInt
 * serialisation. Replacing the class would skip exactly the code worth testing.
 *
 * **And the vault key must be real.** `crypto.ts` refuses a key that is not 32
 * bytes, so a harness that forgot to set one would fail in `seal()` with a
 * message about key length while the test was ostensibly about authorizations.
 */
export type CardsDb = DatabaseHandle<typeof schema>;

export function metricsStub(): MetricsService {
  return { registry: new Registry() } as unknown as MetricsService;
}

/**
 * Real `CardMetrics` on a throwaway registry.
 *
 * Not a mock: a duplicate metric name or an undeclared label is a real error
 * that only surfaces when the counters are constructed and incremented — which
 * is how `finfusion_card_open_hold_minor` was caught being registered against
 * prom-client's default registry instead of the one `/metrics` scrapes.
 */
export function cardMetrics(): CardMetrics {
  return new CardMetrics(metricsStub());
}

export function newUserId(): string {
  return randomUUID();
}

// --- Fake money service --------------------------------------------------------

export interface FakeLedger {
  /** account code -> minor units */
  balances: Map<string, bigint>;
  /** idempotency key -> entry id */
  entries: Map<string, string>;
  /** Every entry received, in order — including replays. */
  received: Array<{
    idempotencyKey: string;
    type: string;
    postings: Array<{ account: string; direction: string; amountMinor: string }>;
  }>;
  /** Force the next N posting attempts to fail with this status. */
  failNext: { count: number; status: number };
}

export interface FakeMoney {
  url: string;
  ledger: FakeLedger;
  close: () => Promise<void>;
}

/**
 * The assets a card may be denominated in, plus two that must be refused.
 *
 * `BTC` is here on purpose: `CardsService.create` asks the catalogue for the
 * fiat list and refuses anything else, and a catalogue with no non-fiat asset in
 * it could not tell a working refusal from an absent one.
 */
const ASSET_SCALES: Record<string, number> = {
  USD: 2,
  EUR: 2,
  PKR: 2,
  GBP: 2,
  AED: 2,
  JPY: 0,
  KWD: 3,
  BTC: 8,
};

const FIAT = ['USD', 'EUR', 'PKR', 'GBP', 'AED', 'JPY', 'KWD'];

export async function startFakeMoney(internalKey = 'dev-internal-key'): Promise<FakeMoney> {
  const ledger: FakeLedger = {
    balances: new Map(),
    entries: new Map(),
    received: [],
    failNext: { count: 0, status: 503 },
  };

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.headers['x-internal-key'] !== internalKey) return send(401, { message: 'bad key' });

    /*
     * The *prefixed* paths the real service exposes.
     *
     * `bootstrapService` mounts everything under `/api/v1`, and serving bare
     * `/internal/...` here is how a wrong client URL passes a test suite and
     * then 404s against the live stack. The card client had this exact bug
     * once — it called the public `/assets` rather than `/internal/assets`.
     */
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/api/v1/internal/assets') {
      /*
       * `type`, not `kind`.
       *
       * `MoneyClient.fiatAssets()` filters on `a.type === 'fiat'`, and the first
       * version of this fake called the field `kind` — so every asset was
       * filtered out, `create` reported "Cards can be issued in ." with an empty
       * list, and eighteen tests failed on a message about currencies while the
       * currencies were fine. A fake that invents its own field names tests
       * nothing but itself.
       */
      return send(200, {
        data: Object.entries(ASSET_SCALES).map(([code, scale]) => ({
          code,
          scale,
          type: FIAT.includes(code) ? 'fiat' : 'crypto',
          enabled: true,
        })),
        meta: { total: Object.keys(ASSET_SCALES).length },
      });
    }

    // P6.8: what a chargeback reversal reads before deciding how much it can collect.
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/ledger/balance') {
      const account = url.searchParams.get('account') ?? '';
      return send(200, { account, balanceMinor: (ledger.balances.get(account) ?? 0n).toString() });
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/internal/ledger/entries') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (ledger.failNext.count > 0) {
          ledger.failNext.count -= 1;
          return send(ledger.failNext.status, { message: 'injected failure' });
        }

        const key = req.headers['idempotency-key'] as string | undefined;
        if (!key || key.length < 8) return send(400, { message: 'Idempotency-Key required' });

        const body = JSON.parse(raw) as {
          type: string;
          postings: Array<{ account: string; direction: 'DR' | 'CR'; amountMinor: string }>;
        };
        ledger.received.push({ idempotencyKey: key, type: body.type, postings: body.postings });

        // Replay: the same key never posts twice. The derived-idempotency test
        // depends on this, so the fake enforces it for real.
        const seen = ledger.entries.get(key);
        if (seen) return send(201, { entryId: seen, replayed: true });

        // The overdraft guard, on debited user legs only — system accounts are
        // allowed to go negative, exactly as in the real chart of accounts.
        // This is what turns "no money" into a 402 decline rather than a 500.
        for (const p of body.postings) {
          if (p.direction !== 'DR' || !p.account.startsWith('LIABILITY:USER:')) continue;
          const current = ledger.balances.get(p.account) ?? 0n;
          if (current < BigInt(p.amountMinor)) {
            return send(422, {
              error: {
                code: 'insufficient_funds',
                message: `Insufficient funds in ${p.account}: balance ${current}, needs ${p.amountMinor}`,
              },
            });
          }
        }

        for (const p of body.postings) {
          const delta = p.direction === 'CR' ? BigInt(p.amountMinor) : -BigInt(p.amountMinor);
          ledger.balances.set(p.account, (ledger.balances.get(p.account) ?? 0n) + delta);
        }

        const entryId = randomUUID();
        ledger.entries.set(key, entryId);
        return send(201, { entryId, replayed: false });
      });
      return undefined;
    }

    return send(404, { message: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, ledger, close: () => closeServer(server) };
}

/** Credits a user's AVAILABLE account in the fake ledger, bypassing posting. */
export function fundFake(fake: FakeMoney, userId: string, asset: string, minor: bigint): void {
  const code = `LIABILITY:USER:${userId}:${asset}:AVAILABLE`;
  fake.ledger.balances.set(code, (fake.ledger.balances.get(code) ?? 0n) + minor);
}

/** A user's balance in the fake ledger. `sub` defaults to `AVAILABLE`. */
export function fakeBalance(
  fake: FakeMoney,
  userId: string,
  asset: string,
  sub = 'AVAILABLE',
): bigint {
  return fake.ledger.balances.get(`LIABILITY:USER:${userId}:${asset}:${sub}`) ?? 0n;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

// --- The database --------------------------------------------------------------

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations');

let shared: { db: CardsDb; close: () => Promise<void> } | null = null;

/**
 * Refuse to run while the card service is up.
 *
 * Same reasoning as the payments harness, and the same hazard: these tests share
 * a database with the dev stack, and `card.jobs.ts` runs timers that expire
 * authorizations, advance physical orders and sweep open holds. Any of those can
 * act on a row a test created a moment ago, producing a red run that reads as a
 * regression in code that is fine.
 *
 * A loud stop beats a confusing red. The real fix is a dedicated test database —
 * see `docs/known-gaps.md`.
 */
async function assertServicesStopped(): Promise<void> {
  if (process.env.ALLOW_TESTS_WITH_STACK_UP === '1') return;
  const { createConnection } = await import('node:net');
  const listening = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 3008 })
      .on('connect', () => {
        socket.destroy();
        resolve(true);
      })
      .on('error', () => resolve(false));
    setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 400);
  });

  if (listening) {
    throw new Error(
      '\n\n  The card-issuing service is running on :3008 and shares this database.\n' +
        '  Its jobs expire authorizations and advance orders these tests create,\n' +
        '  producing failures that look like bugs in the code and are not.\n\n' +
        '  Stop it first:  powershell -File scripts\\stop-services.ps1\n' +
        '  Override (not advised):  ALLOW_TESTS_WITH_STACK_UP=1\n',
    );
  }
}

export async function cardsDb(): Promise<CardsDb> {
  if (shared) return shared.db;
  await assertServicesStopped();

  /*
   * A belt-and-braces default, matching `vitest.setup.ts`.
   *
   * The setup file is where this really belongs — `loadCardEnv()` runs in a
   * field initializer, so by the time any spec body executes the environment has
   * already been read. This line exists so a caller that imports the harness
   * outside vitest still gets a usable key rather than a message about AES key
   * length in a test about authorizations.
   *
   * 64 hex characters, which is what the schema requires; base64 is refused.
   */
  process.env.CARD_VAULT_KEY ??= Buffer.alloc(32, 7).toString('hex');
  process.env.INTERNAL_API_KEY ??= 'dev-internal-key';

  const url = process.env.DATABASE_URL ?? 'postgres://finfusion:finfusion@localhost:5433/finfusion';
  const db = createDatabase(schema, { url, schema: 'cards' });
  await runMigrations(db.client, 'cards', migrationsDir);
  shared = {
    db,
    close: async () => {
      await db.client.end();
      shared = null;
    },
  };
  return db;
}

export async function closeCardsDb(): Promise<void> {
  await shared?.close();
}
