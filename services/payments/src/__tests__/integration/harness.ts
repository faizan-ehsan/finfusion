import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry, type MetricsService } from '@finfusion/platform';
import { createDatabase, runMigrations, type DatabaseHandle } from '@finfusion/persistence';
import { schema } from '../../db/schema.js';
import { PaymentsMetrics } from '../../metrics/payments.metrics.js';

/**
 * Integration harness for the payments service.
 *
 * Two decisions worth stating.
 *
 * **Real Postgres.** Everything this service guarantees — one debit under a
 * retry storm, append-only status history, rolling-window limits — is enforced
 * by unique indexes, triggers and aggregate queries. A mocked database would
 * only test the mock.
 *
 * **A real HTTP stand-in for the money and profile services, not a stubbed
 * class.** `MoneyClient` and `ProfileClient` contain the parts most likely to
 * break in production: header wiring, status-code translation, JSON shapes,
 * BigInt serialisation. Replacing those classes with fakes would skip exactly
 * the code worth testing, so instead the harness runs tiny HTTP servers that
 * speak the same contract the real services do — including a ledger model that
 * enforces idempotency and refuses overdrafts.
 */
export type PaymentsDb = DatabaseHandle<typeof schema>;

export function metricsStub(): MetricsService {
  return { registry: new Registry() } as unknown as MetricsService;
}

/**
 * Real `PaymentsMetrics` on a throwaway registry.
 *
 * Not a mock: the metric definitions themselves can be wrong — a duplicate
 * name, a label that is not declared — and those errors only surface when the
 * counters are actually constructed and incremented. A stub would hide exactly
 * the class of bug worth catching, and a fresh registry per instance keeps
 * counts from one spec out of another.
 */
export function paymentsMetrics(): PaymentsMetrics {
  return new PaymentsMetrics(metricsStub());
}

export function newUserId(): string {
  return randomUUID();
}

// --- Fake money service -----------------------------------------------------

export interface FakeLedger {
  /** account code -> minor units */
  balances: Map<string, bigint>;
  /** idempotency key -> entry id */
  entries: Map<string, string>;
  /** Every entry body received, in order — including duplicates that replayed. */
  received: Array<{ idempotencyKey: string; postings: Array<{ account: string; direction: string; amountMinor: string }> }>;
  /** Force the next N posting attempts to fail with this status. */
  failNext: { count: number; status: number };
  /**
   * USD cents per **one million major units**, keyed by asset. Scaled that far
   * up so a currency worth a fraction of a cent (PKR ≈ $0.0036) is still an
   * exact integer here — the real engine has the same problem and solves it the
   * same way. Unset assets default to $1.00 per major unit.
   */
  usdRates: Map<string, bigint>;
}

/** USD cents per million major units, for an asset worth exactly one dollar. */
export const USD_PER_MILLION_DEFAULT = 100_000_000n;

export interface FakeMoney {
  url: string;
  ledger: FakeLedger;
  close: () => Promise<void>;
}

// GBP, AED, INR and NGN are here because the M04 corridors send and receive in
// them. An asset the catalogue does not know is not a defaultable case — the
// client throws — so a corridor whose currency is missing would fail for a
// reason that has nothing to do with what the test is checking.
const ASSET_SCALES: Record<string, number> = {
  USD: 2,
  EUR: 2,
  PKR: 2,
  GBP: 2,
  AED: 2,
  INR: 2,
  NGN: 2,
  JPY: 0,
  KWD: 3,
  BTC: 8,
};

export async function startFakeMoney(internalKey = 'dev-internal-key'): Promise<FakeMoney> {
  const ledger: FakeLedger = {
    balances: new Map(),
    entries: new Map(),
    received: [],
    failNext: { count: 0, status: 503 },
    usdRates: new Map(),
  };

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.headers['x-internal-key'] !== internalKey) return send(401, { message: 'bad key' });

    // The fakes serve the *prefixed* paths the real services expose
    // (`bootstrapService` mounts everything under /api/v1). Serving bare
    // `/internal/...` here is how a wrong client URL passed the test suite and
    // then 404'd against the live stack.
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/api/v1/internal/assets') {
      return send(200, {
        data: Object.entries(ASSET_SCALES).map(([code, scale]) => ({ code, scale })),
        meta: { total: Object.keys(ASSET_SCALES).length },
      });
    }

    /*
     * One account's balance — M04 savings.
     *
     * The fake answers from the same `balances` map every posting updates, so a
     * pocket's balance here is genuinely derived from the entries that were
     * posted rather than from anything the test set directly. That is the
     * property the real design depends on: there is no balance column anywhere,
     * and a fake with its own bookkeeping would hide a service that had
     * invented one.
     */
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/ledger/balance') {
      const account = url.searchParams.get('account') ?? '';
      if (!account) return send(400, { message: 'account query parameter is required' });
      return send(200, {
        account,
        balanceMinor: (ledger.balances.get(account) ?? 0n).toString(),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/internal/fx/usd-value') {
      const asset = url.searchParams.get('asset') ?? 'USD';
      const amountMinor = BigInt(url.searchParams.get('amountMinor') ?? '0');
      // Default: treat every asset as worth exactly one dollar per major unit,
      // so a test that does not care about FX gets predictable numbers.
      const perMillion = ledger.usdRates.get(asset) ?? USD_PER_MILLION_DEFAULT;
      const scale = ASSET_SCALES[asset] ?? 2;
      const usdMinor = (amountMinor * perMillion) / (10n ** BigInt(scale) * 1_000_000n);
      return send(200, { asset, amountMinor: amountMinor.toString(), usdMinor: usdMinor.toString() });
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
        ledger.received.push({ idempotencyKey: key, postings: body.postings });

        // Replay: the same key never posts twice. This is the property the
        // retry-storm test depends on, so the fake enforces it for real.
        const seen = ledger.entries.get(key);
        if (seen) return send(201, { entryId: seen, replayed: true });

        // Overdraft guard, on the debited user leg only (system accounts are
        // allowed to go negative, exactly as in the real chart of accounts).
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
  return {
    url: `http://127.0.0.1:${port}`,
    ledger,
    close: () => closeServer(server),
  };
}

/** Credits a user's AVAILABLE account in the fake ledger, bypassing posting. */
export function fundFake(fake: FakeMoney, userId: string, asset: string, minor: bigint): void {
  const code = `LIABILITY:USER:${userId}:${asset}:AVAILABLE`;
  fake.ledger.balances.set(code, (fake.ledger.balances.get(code) ?? 0n) + minor);
}

/**
 * A user's balance in the fake ledger.
 *
 * `sub` defaults to `AVAILABLE`. Pass `SAVINGS:<pocketId>` to read a savings
 * pocket (M04), which is a real sub-account rather than a column — see the
 * savings migration for why there is no balance stored anywhere else.
 */
export function fakeBalance(
  fake: FakeMoney,
  userId: string,
  asset: string,
  sub = 'AVAILABLE',
): bigint {
  return fake.ledger.balances.get(`LIABILITY:USER:${userId}:${asset}:${sub}`) ?? 0n;
}

// --- Fake user-profile service ---------------------------------------------

// --- Fake identity-kyc service ----------------------------------------------

export interface FakeKyc {
  url: string;
  /** userId -> tier. Anyone absent is tier0, exactly as the real service says. */
  tiers: Map<string, string>;
  /** Set to make the service unreachable, so callers' fail-closed path is real. */
  down: { value: boolean };
  close: () => Promise<void>;
}

/**
 * Stands in for `GET /internal/kyc/tier`.
 *
 * Small, but it earns its place: unattended runs read a tier from here rather
 * than from a token, and "the KYC service is down" has to resolve to tier0
 * rather than to unlimited. A stubbed client would let that path rot.
 */
export async function startFakeKyc(internalKey = 'dev-internal-key'): Promise<FakeKyc> {
  const tiers = new Map<string, string>();
  const down = { value: false };

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (down.value) return send(503, { message: 'kyc down' });
    if (req.headers['x-internal-key'] !== internalKey) return send(401, { message: 'bad key' });

    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/v1/internal/kyc/tier') {
      const userId = url.searchParams.get('userId') ?? '';
      return send(200, { userId, tier: tiers.get(userId) ?? 'tier0' });
    }
    return send(404, { message: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, tiers, down, close: () => closeServer(server) };
}

export interface FakeContact {
  id: string;
  name: string;
  tag: string | null;
  email: string | null;
  phone: string | null;
  favorite: boolean;
}

export interface FakeProfile {
  url: string;
  /** handle (lowercased) -> userId */
  handles: Map<string, string>;
  /** userId -> display name */
  names: Map<string, string>;
  /** owner userId -> their address book */
  contacts: Map<string, FakeContact[]>;
  close: () => Promise<void>;
}

export async function startFakeProfile(internalKey = 'dev-internal-key'): Promise<FakeProfile> {
  const handles = new Map<string, string>();
  const names = new Map<string, string>();
  const contacts = new Map<string, FakeContact[]>();

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-internal-key'] !== internalKey) return send(401, { message: 'bad key' });

    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/api/v1/internal/profile/resolve') {
      const handle = (url.searchParams.get('handle') ?? '').toLowerCase();
      const userId = handles.get(handle);
      if (!userId) return send(404, { message: 'No account matches that handle' });
      return send(200, {
        userId,
        displayName: names.get(userId) ?? 'FinFusion user',
        tag: handle.startsWith('@') ? handle.slice(1) : null,
        avatarKey: null,
        matchedOn: handle.startsWith('@') ? 'tag' : handle.includes('@') ? 'email' : 'phone',
      });
    }

    /*
     * Bulk handle resolution — payout validation (M04).
     *
     * Mirrors the real endpoint's contract exactly, including the part that is
     * easy to get wrong in a fake: an unmatched handle is simply **absent** from
     * the reply rather than an error or a null. Validating a 10,000-row payroll
     * file, a handful of unknown recipients is an ordinary outcome, and a fake
     * that threw instead would let a service which mishandled that pass.
     */
    if (req.method === 'POST' && url.pathname === '/api/v1/internal/profile/resolve-many') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { handles?: string[] };
        const data: Record<string, unknown> = {};
        for (const h of body.handles ?? []) {
          const userId = handles.get(h.toLowerCase());
          if (!userId) continue;
          data[h] = {
            userId,
            displayName: names.get(userId) ?? 'FinFusion user',
            tag: h.startsWith('@') ? h.slice(1) : null,
            matchedOn: h.startsWith('@') ? 'tag' : h.includes('@') ? 'email' : 'phone',
          };
        }
        send(200, { data });
      });
      return;
    }

    if (url.pathname === '/api/v1/internal/profile/display-names') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      const data: Record<string, string> = {};
      for (const id of ids) if (names.has(id)) data[id] = names.get(id)!;
      return send(200, { data });
    }

    if (url.pathname === '/api/v1/internal/contacts') {
      const owner = url.searchParams.get('userId') ?? '';
      const all = contacts.get(owner) ?? [];
      const onlyFavorites = url.searchParams.get('favorite') === 'true';
      return send(200, { data: onlyFavorites ? all.filter((c) => c.favorite) : all });
    }

    return send(404, { message: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    handles,
    names,
    contacts,
    close: () => closeServer(server),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

// --- Database ---------------------------------------------------------------

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'db',
  'migrations',
);

let shared: { db: PaymentsDb; close: () => Promise<void> } | null = null;

/** One migrated connection pool for the whole suite. */
/**
 * Refuse to run while the payments service is up.
 *
 * These tests share a database with the dev stack, and the running service's
 * `RailJobs` timer calls `advanceDue()` on a schedule. `advanceDue` selects *any*
 * due row — including one a test created a moment ago — so the live service
 * advances transfers out from under tests that stubbed only their own instance.
 *
 * The failure this produces is the dangerous kind: a red run that reads as a
 * regression in the retry logic when the logic is fine. It cost a full debugging
 * pass, and it previously masqueraded as *fixed*, because the "three consecutive
 * green runs" that verified an earlier isolation fix all happened to run while
 * the stack was down.
 *
 * A loud stop beats a confusing red. The real fix is a dedicated test database —
 * see `docs/known-gaps.md` — but until then this makes the condition impossible
 * to hit silently.
 */
async function assertServicesStopped(): Promise<void> {
  if (process.env.ALLOW_TESTS_WITH_STACK_UP === '1') return;
  const { createConnection } = await import('node:net');
  const listening = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 3007 })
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
      '\n\n  The payments service is running on :3007 and shares this database.\n' +
        '  Its rail job will advance transfers these tests create, producing\n' +
        '  failures that look like bugs in the code and are not.\n\n' +
        '  Stop it first:  powershell -File scripts\\stop-services.ps1\n' +
        '  Override (not advised):  ALLOW_TESTS_WITH_STACK_UP=1\n',
    );
  }
}

export async function paymentsDb(): Promise<PaymentsDb> {
  if (shared) return shared.db;
  await assertServicesStopped();
  const url =
    process.env.DATABASE_URL ?? 'postgres://finfusion:finfusion@localhost:5433/finfusion';
  const db = createDatabase(schema, { url, schema: 'payments' });
  await runMigrations(db.client, 'payments', migrationsDir);
  shared = { db, close: async () => { await db.close(); shared = null; } };
  return db;
}

export async function closePaymentsDb(): Promise<void> {
  if (shared) await shared.close();
}
