import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry, type MetricsService } from '@finfusion/platform';
import { createDatabase, runMigrations, type DatabaseHandle } from '@finfusion/persistence';
import { schema } from '../../db/schema.js';
import { EngagementMetrics } from '../../metrics/engagement.metrics.js';

/**
 * Integration harness for the engagement service — the merchant service's,
 * for its reasons:
 *
 * - **Real Postgres**, in the suite's own database, because the CHECKs in the
 *   migrations are rules (one agent per person, a submitted application has its
 *   details, a fee's shares never exceed it) and a mocked database proves none.
 * - **Real HTTP stand-ins** for money, identity-kyc, user-profile, notification
 *   and object storage, serving the *prefixed* `/api/v1/internal/...` paths the
 *   real services mount: the clients' URLs, headers and error translation are
 *   the parts most likely to be wrong.
 */
export type EngagementHandleDb = DatabaseHandle<typeof schema>;

export function engagementMetrics(): EngagementMetrics {
  return new EngagementMetrics({ registry: new Registry() } as unknown as MetricsService);
}

export const newId = (): string => randomUUID();

// --- A tiny JSON server -----------------------------------------------------------

type Handler = (req: IncomingMessage, url: URL, body: unknown) => { status: number; body: unknown } | undefined;

export interface Fake {
  url: string;
  close: () => Promise<void>;
}

async function startFake(handler: Handler, internalKey = 'dev-internal-key'): Promise<Fake> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers['x-internal-key'] !== internalKey) return send(401, { message: 'bad internal key' });
      const url = new URL(req.url ?? '/', 'http://localhost');
      const out = handler(req, url, raw ? JSON.parse(raw) : undefined);
      return out ? send(out.status, out.body) : send(404, { message: `no route ${req.method} ${url.pathname}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => closeServer(server) };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

// --- money ------------------------------------------------------------------------

const ASSETS: Record<string, { scale: number; type: string }> = {
  USD: { scale: 2, type: 'fiat' },
  EUR: { scale: 2, type: 'fiat' },
  PKR: { scale: 2, type: 'fiat' },
  JPY: { scale: 0, type: 'fiat' },
  BTC: { scale: 8, type: 'crypto' },
};

export interface FakeMoney extends Fake {
  balances: Map<string, bigint>;
  entries: Map<string, string>;
  received: Array<{ idempotencyKey: string; type: string; postings: Array<{ account: string; direction: string; amountMinor: string }> }>;
  /**
   * Fail the next N postings with this status. `lostReply` posts the entry and
   * then answers 503 — the timeout-after-success that idempotency keys exist for.
   */
  // Readonly so a test mutates it rather than replacing it: the server closure
  // holds this object, and a replaced one is silently ignored.
  readonly failNext: { count: number; status: number; lostReply?: boolean };
  /** Every posting that landed, with when — for the statement reads (P7.4). Tests may push their own. */
  readonly log: Array<{ account: string; direction: 'DR' | 'CR'; amountMinor: bigint; type: string; entryId: string; at: Date }>;
}

/** The ledger, including the I4 guard on *every* liability — users, agents and the points pool alike. */
export async function startFakeMoney(): Promise<FakeMoney> {
  const balances = new Map<string, bigint>();
  const entries = new Map<string, string>();
  const received: FakeMoney['received'] = [];
  const failNext: FakeMoney['failNext'] = { count: 0, status: 503 };
  const log: FakeMoney['log'] = [];
  const signed = (d: 'DR' | 'CR', v: bigint) => (d === 'CR' ? v : -v);
  const fake = await startFake((req, url, body) => {
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/ledger/statement') {
      const account = url.searchParams.get('account') ?? '';
      const from = new Date(url.searchParams.get('from') ?? '');
      const to = new Date(url.searchParams.get('to') ?? '');
      const mine = log.filter((l) => l.account === account).sort((x, y) => x.at.getTime() - y.at.getTime());
      const before = mine.filter((l) => l.at < from);
      const inside = mine.filter((l) => l.at >= from && l.at < to);
      const opening = before.reduce((t, l) => t + signed(l.direction, l.amountMinor), 0n);
      const credits = inside.filter((l) => l.direction === 'CR').reduce((t, l) => t + l.amountMinor, 0n);
      const debits = inside.filter((l) => l.direction === 'DR').reduce((t, l) => t + l.amountMinor, 0n);
      return {
        status: 200,
        body: {
          account,
          openingMinor: opening.toString(),
          closingMinor: (opening + credits - debits).toString(),
          creditsMinor: credits.toString(),
          debitsMinor: debits.toString(),
          count: inside.length,
          truncated: false,
          lines: inside.map((l) => ({ entryId: l.entryId, direction: l.direction, amountMinor: l.amountMinor.toString(), type: l.type, metadata: {}, createdAt: l.at.toISOString() })),
        },
      };
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/ledger/wallet-summary') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const from = new Date(url.searchParams.get('from') ?? '');
      const to = new Date(url.searchParams.get('to') ?? '');
      const mine = log.filter((l) => l.account.startsWith(prefix) && l.at < to);
      const byType = new Map<string, { type: string; direction: string; totalMinor: bigint; count: number }>();
      for (const l of mine.filter((x) => x.at >= from)) {
        const k = `${l.type}|${l.direction}`;
        const e = byType.get(k) ?? { type: l.type, direction: l.direction, totalMinor: 0n, count: 0 };
        e.totalMinor += l.amountMinor;
        e.count++;
        byType.set(k, e);
      }
      const bySub = new Map<string, { sub: string; balanceMinor: bigint; firstAt: Date }>();
      for (const l of mine) {
        const sub = l.account.slice(prefix.length);
        const e = bySub.get(sub) ?? { sub, balanceMinor: 0n, firstAt: l.at };
        e.balanceMinor += signed(l.direction, l.amountMinor);
        if (l.at < e.firstAt) e.firstAt = l.at;
        bySub.set(sub, e);
      }
      return {
        status: 200,
        body: {
          prefix,
          byType: [...byType.values()].map((e) => ({ ...e, totalMinor: e.totalMinor.toString() })),
          bySub: [...bySub.values()].map((e) => ({ sub: e.sub, balanceMinor: e.balanceMinor.toString(), firstAt: e.firstAt.toISOString() })),
        },
      };
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/ledger/active-wallets') {
      const from = new Date(url.searchParams.get('from') ?? '');
      const to = new Date(url.searchParams.get('to') ?? '');
      const after = url.searchParams.get('after');
      const limit = Number(url.searchParams.get('limit') ?? '50');
      const codes = [...new Set(log.filter((l) => l.at >= from && l.at < to && /^LIABILITY:USER:[^:]+:[A-Z0-9]+:AVAILABLE$/.test(l.account)).map((l) => l.account))]
        .sort()
        .filter((c) => !after || c > after);
      const page = codes.slice(0, limit);
      const hasMore = codes.length > limit;
      return {
        status: 200,
        body: {
          data: page.map((c) => {
            const [, , userId, asset] = c.split(':');
            return { userId, asset };
          }),
          meta: { nextCursor: hasMore ? page[page.length - 1] : null, hasMore },
        },
      };
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/assets') {
      return {
        status: 200,
        body: { data: Object.entries(ASSETS).map(([code, a]) => ({ code, scale: a.scale, type: a.type, enabled: true })) },
      };
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/ledger/balance') {
      const account = url.searchParams.get('account') ?? '';
      return { status: 200, body: { account, balanceMinor: (balances.get(account) ?? 0n).toString() } };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/internal/ledger/entries') {
      const key = req.headers['idempotency-key'] as string | undefined;
      if (!key || key.length < 8) return { status: 400, body: { message: 'Idempotency-Key required' } };
      const entry = body as { type: string; postings: Array<{ account: string; direction: 'DR' | 'CR'; amountMinor: string }> };
      const lose = failNext.count > 0 && failNext.lostReply === true;
      if (failNext.count > 0 && !lose) {
        failNext.count--;
        return { status: failNext.status, body: { message: 'injected failure' } };
      }
      received.push({ idempotencyKey: key, type: entry.type, postings: entry.postings });
      const seen = entries.get(key);
      if (seen) return { status: 201, body: { entryId: seen, replayed: true } };
      for (const p of entry.postings) {
        if (p.direction !== 'DR' || !p.account.startsWith('LIABILITY:')) continue;
        const current = balances.get(p.account) ?? 0n;
        if (current < BigInt(p.amountMinor)) {
          return { status: 422, body: { error: { code: 'insufficient_funds', message: `Insufficient funds in ${p.account}` } } };
        }
      }
      for (const p of entry.postings) {
        const signed = (p.account.startsWith('LIABILITY:') || p.account.startsWith('INCOME:') || p.account.startsWith('EQUITY:'))
          ? (p.direction === 'CR' ? 1n : -1n)
          : (p.direction === 'DR' ? -1n : 1n);
        balances.set(p.account, (balances.get(p.account) ?? 0n) + signed * BigInt(p.amountMinor));
      }
      const entryId = randomUUID();
      entries.set(key, entryId);
      for (const p of entry.postings) log.push({ account: p.account, direction: p.direction, amountMinor: BigInt(p.amountMinor), type: entry.type, entryId, at: new Date() });
      if (lose) {
        failNext.count--;
        return { status: 503, body: { message: 'posted, but the reply was lost' } };
      }
      return { status: 201, body: { entryId, replayed: false } };
    }
    return undefined;
  });
  return { ...fake, balances, entries, received, failNext, log };
}

/** A ledger balance by account code, CR-positive for liabilities. */
export function balanceOf(money: FakeMoney, code: string): bigint {
  return money.balances.get(code) ?? 0n;
}

export function fund(money: FakeMoney, userId: string, asset: string, minor: bigint): void {
  const code = `LIABILITY:USER:${userId}:${asset}:AVAILABLE`;
  money.balances.set(code, (money.balances.get(code) ?? 0n) + minor);
}

// --- identity-kyc (tiers) ------------------------------------------------------------

export interface FakeKyc extends Fake {
  tiers: Map<string, string>;
}

/** identity-kyc's `/internal/kyc/tier` — tier0 for anyone it has not been told about. */
export async function startFakeKyc(): Promise<FakeKyc> {
  const tiers = new Map<string, string>();
  const fake = await startFake((req, url) => {
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/kyc/tier') {
      const userId = url.searchParams.get('userId') ?? '';
      return { status: 200, body: { userId, tier: tiers.get(userId) ?? 'tier0' } };
    }
    return undefined;
  });
  return { ...fake, tiers };
}

// --- user-profile ----------------------------------------------------------------------

export interface FakeProfile extends Fake {
  add: (handle: string, displayName: string) => string;
  names: Map<string, string>;
}

export async function startFakeProfile(): Promise<FakeProfile> {
  const handles = new Map<string, string>();
  const names = new Map<string, string>();
  const fake = await startFake((req, url) => {
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/profile/resolve') {
      const userId = handles.get((url.searchParams.get('handle') ?? '').toLowerCase());
      if (!userId) return { status: 404, body: { message: 'No account matches that handle' } };
      return { status: 200, body: { userId, displayName: names.get(userId), tag: null, matchedOn: 'tag' } };
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/internal/profile/display-names') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      return { status: 200, body: { data: Object.fromEntries(ids.filter((i) => names.has(i)).map((i) => [i, names.get(i)])) } };
    }
    return undefined;
  });
  return {
    ...fake,
    names,
    add: (handle, displayName) => {
      const id = randomUUID();
      handles.set(handle.toLowerCase(), id);
      names.set(id, displayName);
      return id;
    },
  };
}

// --- notification --------------------------------------------------------------------------

export interface FakeNotify extends Fake {
  sent: Array<{ userId: string; templateKey: string; vars: Record<string, string> }>;
  /** `send-email`: an address with no FinFusion account behind it. */
  emailed: Array<{ email: string; templateKey: string; vars: Record<string, string> }>;
  failNext: { count: number };
}

export async function startFakeNotify(): Promise<FakeNotify> {
  const sent: FakeNotify['sent'] = [];
  const emailed: FakeNotify['emailed'] = [];
  const failNext = { count: 0 };
  const fake = await startFake((req, url, body) => {
    const send = url.pathname === '/api/v1/notifications/send';
    const email = url.pathname === '/api/v1/notifications/send-email';
    if (req.method === 'POST' && (send || email)) {
      if (failNext.count > 0) {
        failNext.count--;
        return { status: 503, body: { message: 'injected' } };
      }
      if (send) sent.push(body as FakeNotify['sent'][number]);
      else emailed.push(body as FakeNotify['emailed'][number]);
      return { status: 201, body: { ok: true } };
    }
    return undefined;
  });
  return { ...fake, sent, emailed, failNext };
}

// --- payments (the customer's limits and feed for agent cash) -----------------------------------------------

export interface FakeAgentCash {
  id: string;
  userId: string;
  kind: 'cash_in' | 'cash_out';
  status: 'pending' | 'completed' | 'failed';
  amountMinor: string;
  feeMinor: string;
  entryId?: string;
  reason?: string;
}

export interface FakePayments extends Fake {
  rows: Map<string, FakeAgentCash>;
  /** A customer whose next cash-out authorizations payments refuses, and how. */
  refuse: Map<string, { code: string; message: string }>;
  readonly down: { value: boolean };
}

/** `services/payments/src/agent-cash`'s internal routes, as the engagement service calls them. */
export async function startFakePayments(): Promise<FakePayments> {
  const rows = new Map<string, FakeAgentCash>();
  const refuse = new Map<string, { code: string; message: string }>();
  const down = { value: false };
  const fake = await startFake((req, url, body) => {
    if (down.value) return { status: 503, body: { message: 'payments down' } };
    const b = (body ?? {}) as Record<string, string>;
    if (req.method === 'POST' && url.pathname === '/api/v1/internal/agent-cash/cash-out/authorize') {
      const no = refuse.get(b.userId);
      if (no) return { status: 422, body: { error: { code: no.code, message: no.message, details: [{ field: 'amount', issue: 'daily_limit' }] } } };
      const existing = rows.get(b.id);
      if (!existing) rows.set(b.id, { id: b.id, userId: b.userId, kind: 'cash_out', status: 'pending', amountMinor: b.amountMinor, feeMinor: b.feeMinor });
      return { status: 200, body: { id: b.id, status: 'pending', usdMinor: '0', replayed: Boolean(existing) } };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/internal/agent-cash/cash-in') {
      const stored = !rows.has(b.id);
      if (stored) {
        rows.set(b.id, { id: b.id, userId: b.userId, kind: 'cash_in', status: 'completed', amountMinor: b.amountMinor, feeMinor: b.feeMinor, entryId: b.entryId });
      }
      return { status: 200, body: { id: b.id, stored } };
    }
    const m = /^\/api\/v1\/internal\/agent-cash\/([0-9a-f-]{36})\/(complete|fail)$/.exec(url.pathname);
    if (req.method === 'POST' && m) {
      const row = rows.get(m[1]);
      if (!row) return { status: 404, body: { error: { code: 'not_found', message: 'Agent cash operation not found' } } };
      const wanted = m[2] === 'complete' ? 'completed' : 'failed';
      if (row.status === 'pending') {
        row.status = wanted;
        if (wanted === 'completed') row.entryId = b.entryId;
        else row.reason = b.reason;
      } else if (row.status !== wanted) {
        return { status: 409, body: { error: { code: 'conflict', message: `already ${row.status}` } } };
      }
      return { status: 200, body: { id: row.id, status: row.status } };
    }
    return undefined;
  });
  return { ...fake, rows, refuse, down };
}

// --- Object storage (agent documents, statements) ------------------------------------------------------

export interface FakeS3 extends Fake {
  /** `/<bucket>/<key>` -> the object. */
  objects: Map<string, { body: Buffer; contentType: string }>;
  /** Requests that arrived without a SigV4 `authorization` header — always none. */
  unsigned: number;
  /** Answer the next N writes with 503. */
  down: { count: number };
}

/**
 * MinIO's three verbs, enough for `S3Client`: a bucket HEAD/PUT, object PUT
 * and GET. It checks that every request is signed — the signature itself is
 * payments' tested code — and stores the bytes exactly as they arrived.
 */
export async function startFakeS3(): Promise<FakeS3> {
  const objects: FakeS3['objects'] = new Map();
  const buckets = new Set<string>();
  const down = { count: 0 };
  const state = { unsigned: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
      const [, bucket, ...rest] = path.split('/');
      const key = rest.join('/');
      const end = (status: number, body?: Buffer, type = 'application/xml') => {
        res.writeHead(status, body ? { 'content-type': type, 'content-length': String(body.length) } : {});
        res.end(body);
      };
      if (!String(req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256 ')) {
        state.unsigned++;
        return end(403, Buffer.from('<Error><Code>AccessDenied</Code></Error>'));
      }
      if (!key) {
        if (req.method === 'HEAD') return end(buckets.has(bucket) ? 200 : 404);
        if (req.method === 'PUT') {
          buckets.add(bucket);
          return end(200);
        }
        return end(405);
      }
      if (req.method === 'PUT') {
        if (down.count > 0) {
          down.count--;
          return end(503, Buffer.from('<Error><Code>SlowDown</Code></Error>'));
        }
        if (!buckets.has(bucket)) return end(404, Buffer.from('<Error><Code>NoSuchBucket</Code></Error>'));
        objects.set(path, { body: Buffer.concat(chunks), contentType: String(req.headers['content-type'] ?? 'application/octet-stream') });
        return end(200);
      }
      if (req.method === 'GET') {
        const o = objects.get(path);
        return o ? end(200, o.body, o.contentType) : end(404, Buffer.from('<Error><Code>NoSuchKey</Code></Error>'));
      }
      return end(405);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => closeServer(server),
    objects,
    get unsigned() {
      return state.unsigned;
    },
    down,
  };
}

// --- The database ------------------------------------------------------------------------------

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'db', 'migrations');
let shared: EngagementHandleDb | null = null;

/** The database the running stack uses. */
const STACK_DATABASE = 'finfusion';
/** This suite's own. */
const TEST_DATABASE = 'finfusion_engagement_test';

/**
 * The suite runs in **its own database**, as the merchant suite does since
 * P6.7: every operation these tests make is posted to a fake ledger, and in
 * the stack's database the running service's jobs would act on those rows
 * against the real one. The engagement schema references nothing outside
 * itself, so a separate database costs one `CREATE DATABASE`.
 *
 * `ENGAGEMENT_TEST_DATABASE_URL` overrides it; otherwise it is the stack's URL
 * with the database name swapped.
 */
async function testDatabaseUrl(): Promise<string> {
  if (process.env.ENGAGEMENT_TEST_DATABASE_URL) return process.env.ENGAGEMENT_TEST_DATABASE_URL;
  const base = new URL(process.env.DATABASE_URL ?? 'postgres://finfusion:finfusion@localhost:5433/finfusion');
  const admin = new URL(base.toString());
  admin.pathname = '/postgres';
  const handle = createDatabase({}, { url: admin.toString(), max: 1 });
  try {
    const found = await handle.client`SELECT 1 FROM pg_database WHERE datname = ${TEST_DATABASE}`;
    if (found.length === 0) {
      try {
        await handle.client.unsafe(`CREATE DATABASE "${TEST_DATABASE}"`);
      } catch (e) {
        // Created by someone else in between: the outcome we wanted.
        const code = (e as { code?: string }).code;
        if (code !== '42P04' && code !== '23505') throw e;
      }
    }
  } finally {
    await handle.client.end({ timeout: 5 });
  }
  base.pathname = `/${TEST_DATABASE}`;
  return base.toString();
}

/**
 * Refuse to run against the stack's own database while the engagement service
 * is up: its jobs would act on rows these tests create. In the suite's own
 * database (the default) the two never meet.
 */
async function assertServiceStopped(url: string): Promise<void> {
  if (new URL(url).pathname.replace(/^\//, '') !== STACK_DATABASE) return;
  if (process.env.ALLOW_TESTS_WITH_STACK_UP === '1') return;
  const { createConnection } = await import('node:net');
  const listening = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 3010 })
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
      '\n\n  The engagement service is running on :3010 and shares this database.\n' +
        '  Stop it first:  powershell -File scripts\\stop-services.ps1\n' +
        '  Override (not advised):  ALLOW_TESTS_WITH_STACK_UP=1\n',
    );
  }
}

export async function engagementDb(): Promise<EngagementHandleDb> {
  if (shared) return shared;
  const url = await testDatabaseUrl();
  await assertServiceStopped(url);
  process.env.INTERNAL_API_KEY ??= 'dev-internal-key';
  shared = createDatabase(schema, { url, schema: 'engagement' });
  await runMigrations(shared.client, 'engagement', migrationsDir);
  return shared;
}

export async function closeEngagementDb(): Promise<void> {
  await shared?.client.end();
  shared = null;
}
