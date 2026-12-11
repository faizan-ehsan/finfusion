import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry, type MetricsService } from '@finfusion/platform';
import { createDatabase, runMigrations, type DatabaseHandle } from '@finfusion/persistence';
import { schema } from '../../db/schema.js';
import { MerchantMetrics } from '../../metrics/merchant.metrics.js';

/**
 * Integration harness for the merchant service — card-issuing's shape, for
 * card-issuing's reasons:
 *
 * - **Real Postgres**, because the CHECKs in `0001_merchants.sql` are the rules
 *   (one owner per merchant, live mode only after KYB, invites never grant
 *   ownership) and a mocked database would prove none of them.
 * - **Real HTTP stand-ins** for money, identity-kyc, user-profile and
 *   notification, not stubbed classes: the clients' URLs, headers and error
 *   translation are the parts most likely to be wrong, and every stand-in serves
 *   the *prefixed* `/api/v1/internal/...` paths the real services mount.
 */
export type MerchantHandleDb = DatabaseHandle<typeof schema>;

export function merchantMetrics(): MerchantMetrics {
  return new MerchantMetrics({ registry: new Registry() } as unknown as MetricsService);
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
}

/** The ledger, including the I4 guard on *every* liability — users and merchants alike. */
export async function startFakeMoney(): Promise<FakeMoney> {
  const balances = new Map<string, bigint>();
  const entries = new Map<string, string>();
  const received: FakeMoney['received'] = [];
  const failNext: FakeMoney['failNext'] = { count: 0, status: 503 };
  const fake = await startFake((req, url, body) => {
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
      if (lose) {
        failNext.count--;
        return { status: 503, body: { message: 'posted, but the reply was lost' } };
      }
      return { status: 201, body: { entryId, replayed: false } };
    }
    return undefined;
  });
  return { ...fake, balances, entries, received, failNext };
}

/** A ledger balance by account code, CR-positive for liabilities. */
export function balanceOf(money: FakeMoney, code: string): bigint {
  return money.balances.get(code) ?? 0n;
}

// --- payments (the customer's limits and feed) ---------------------------------------------

export interface FakePayments extends Fake {
  /** paymentId -> what payments knows of it. */
  payments: Map<string, { userId: string; merchantId: string; amountMinor: string; status: 'pending' | 'completed' | 'failed'; entryId?: string; reason?: string }>;
  refunds: Map<string, { paymentId: string; amountMinor: string; entryId: string }>;
  /** P6.7: withdrawals told to the owner's feed, by withdrawal id. */
  withdrawals: Map<string, { userId: string; merchantId: string; merchantName: string; asset: string; amountMinor: string; entryId: string }>;
  /** userId -> the refusal payments answers authorize with (status and error body). */
  refuse: Map<string, { status: number; code: string; message: string; issue: string }>;
  /** Answer the next N calls with 503. */
  down: { count: number };
  calls: string[];
}

/**
 * payments' `/internal/merchant-payments/*` (P6.3b), with its contract: a
 * refusal carries the platform error envelope, a replay answers the first
 * decision, and `fail` on an id it never recorded is a 404.
 */
export async function startFakePayments(): Promise<FakePayments> {
  const payments: FakePayments['payments'] = new Map();
  const refunds: FakePayments['refunds'] = new Map();
  const withdrawals: FakePayments['withdrawals'] = new Map();
  const refuse: FakePayments['refuse'] = new Map();
  const down = { count: 0 };
  const calls: string[] = [];
  const fake = await startFake((req, url, body) => {
    const b = (body ?? {}) as Record<string, string>;
    const isWithdrawal = req.method === 'POST' && url.pathname === '/api/v1/internal/merchant-withdrawals';
    if (!url.pathname.startsWith('/api/v1/internal/merchant-payments') && !isWithdrawal) return undefined;
    calls.push(`${req.method} ${url.pathname}`);
    if (down.count > 0) {
      down.count--;
      return { status: 503, body: { message: 'payments down' } };
    }
    if (isWithdrawal) {
      // Idempotent on the withdrawal id, like the real one (migration 0024).
      if (!withdrawals.has(b.withdrawalId)) {
        withdrawals.set(b.withdrawalId, {
          userId: b.userId,
          merchantId: b.merchantId,
          merchantName: b.merchantName,
          asset: b.asset,
          amountMinor: b.amountMinor,
          entryId: b.entryId,
        });
      }
      return { status: 200, body: { withdrawalId: b.withdrawalId, stored: true } };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/internal/merchant-payments/authorize') {
      const r = refuse.get(b.userId);
      if (r) return { status: r.status, body: { error: { code: r.code, message: r.message, details: [{ issue: r.issue }] } } };
      const existing = payments.get(b.paymentId);
      if (existing) return { status: 200, body: { paymentId: b.paymentId, status: existing.status, usdMinor: b.amountMinor, replayed: true } };
      payments.set(b.paymentId, { userId: b.userId, merchantId: b.merchantId, amountMinor: b.amountMinor, status: 'pending' });
      return { status: 200, body: { paymentId: b.paymentId, status: 'pending', usdMinor: b.amountMinor, replayed: false } };
    }
    const m = url.pathname.match(/^\/api\/v1\/internal\/merchant-payments\/([^/]+)\/(complete|fail|refunds)$/);
    if (!m || req.method !== 'POST') return undefined;
    const p = payments.get(m[1]);
    if (!p) return { status: 404, body: { error: { code: 'not_found', message: 'Merchant payment not found' } } };
    if (m[2] === 'complete') {
      if (p.status === 'failed') return { status: 409, body: { error: { code: 'conflict', message: 'already failed' } } };
      p.status = 'completed';
      p.entryId = b.entryId;
    } else if (m[2] === 'fail') {
      if (p.status === 'completed') return { status: 409, body: { error: { code: 'conflict', message: 'already completed' } } };
      p.status = 'failed';
      p.reason = b.reason;
    } else {
      if (p.status !== 'completed') return { status: 409, body: { error: { code: 'conflict', message: 'not completed' } } };
      refunds.set(b.refundId, { paymentId: m[1], amountMinor: b.amountMinor, entryId: b.entryId });
    }
    return { status: 200, body: { paymentId: m[1], status: p.status } };
  });
  return { ...fake, payments, refunds, withdrawals, refuse, down, calls };
}

// --- card-issuing's acquirer --------------------------------------------------------------------

export interface FakeCardHolder {
  cardId: string;
  userId: string;
  token: string;
  last4: string;
  frozen?: boolean;
  /** Minor units the card can spend; a charge above it is declined. */
  available: bigint;
}

export interface FakeAuthorization {
  id: string;
  merchantId: string;
  cardId: string;
  amount: string;
  asset: string;
  status: 'approved' | 'pending_3ds' | 'captured' | 'voided' | 'declined';
  initiatedBy: 'cardholder' | 'merchant';
  channel: string;
  challengeId: string | null;
  captureId: string | null;
  refunded: bigint;
}

export interface FakeChargeback {
  id: string;
  merchantId: string;
  captureId: string;
  amount: string;
  initiatedBy: 'cardholder' | 'acquirer';
  reasonCode: string;
  reversed: boolean;
}

export interface FakeCard extends Fake {
  cards: Map<string, FakeCardHolder>;
  auths: Map<string, FakeAuthorization>;
  /** P6.8: chargebacks by id — the cardholder's, and those the acquirer returned. */
  chargebacks: Map<string, FakeChargeback>;
  /** A cardholder disputing at their issuer: the chargeback card-issuing would record and relay. */
  cardholderChargeback: (merchantId: string, captureId: string, amount: string, reasonCode?: string) => FakeChargeback;
  registered: Map<string, { name: string; mcc: string; country: string }>;
  /** Payments at or above this many minor units are challenged (cardholder-initiated only). */
  threeDsFloor: { minor: bigint };
  /** Answer the next N calls to this path suffix with 503 — e.g. `capture`. */
  down: Map<string, number>;
  /** Refuse refunds with this issue (the capture was charged back). */
  refuseRefunds: { issue: string | null };
  approve: (authorizationId: string) => void;
  decline: (authorizationId: string) => void;
  add: (userId: string, available?: bigint, frozen?: boolean) => FakeCardHolder;
}

/**
 * card-issuing's `/internal/acquirer/merchants/:id/*` (P6.3a), idempotent on
 * `Idempotency-Key` like the real one: a repeated key answers the first result,
 * error or not. Declines use the platform envelope — 402 `declined`, 403
 * `forbidden` for a card control — with the issue code the checkout shows.
 */
export async function startFakeCard(): Promise<FakeCard> {
  const cards: FakeCard['cards'] = new Map();
  const auths: FakeCard['auths'] = new Map();
  const registered: FakeCard['registered'] = new Map();
  const answers = new Map<string, { status: number; body: unknown }>();
  const down = new Map<string, number>();
  const refuseRefunds: FakeCard['refuseRefunds'] = { issue: null };
  const threeDsFloor = { minor: 50_00n };
  const chargebacks: FakeCard['chargebacks'] = new Map();

  const decline = (status: number, code: string, issue: string, message: string) => ({
    status,
    body: { error: { code, message, details: [{ issue }] } },
  });
  const toMinor = (amount: string) => BigInt(amount.replace('.', ''));

  const fake = await startFake((req, url, body) => {
    const m = url.pathname.match(/^\/api\/v1\/internal\/acquirer\/merchants\/([^/]+)(\/.*)?$/);
    if (!m) return undefined;
    const merchantId = m[1];
    const path = m[2] ?? '';
    const suffix = path.split('/')[1] ?? 'register';
    const left = down.get(suffix) ?? 0;
    if (left > 0) {
      down.set(suffix, left - 1);
      return { status: 503, body: { message: `${suffix} down` } };
    }
    const b = (body ?? {}) as Record<string, unknown>;
    if (req.method === 'PUT' && path === '') {
      registered.set(merchantId, b as { name: string; mcc: string; country: string });
      return { status: 200, body: { networkMerchantId: `ffm-${merchantId}` } };
    }
    if (req.method === 'GET' && path.startsWith('/authorizations/')) {
      const a = auths.get(path.split('/')[2]);
      if (!a || a.merchantId !== merchantId) return { status: 404, body: { error: { code: 'not_found', message: 'Authorization not found' } } };
      const card = [...cards.values()].find((c) => c.cardId === a.cardId)!;
      return {
        status: 200,
        body: {
          authorizationId: a.id,
          status: a.status,
          initiatedBy: a.initiatedBy,
          asset: a.asset,
          amount: a.amount,
          captured: a.captureId ? a.amount : '0.00',
          declineCode: a.status === 'declined' ? 'cardholder_declined' : null,
          declineReason: a.status === 'declined' ? 'The cardholder declined the purchase.' : null,
          card: { last4: card.last4, scheme: 'visa' },
          challenge: a.status === 'pending_3ds' ? { challengeId: a.challengeId, expiresAt: new Date(Date.now() + 600_000).toISOString() } : null,
          captures: a.captureId ? [{ captureId: a.captureId, amount: a.amount }] : [],
        },
      };
    }
    if (req.method === 'POST' && suffix === 'cardholder-verify') {
      // P6.6: the zero-amount account check — nothing moves, so no idempotency key.
      const card = cards.get(String(b.cardId));
      if (!card || card.userId !== b.userId) return { status: 404, body: { error: { code: 'not_found', message: 'Unknown card' } } };
      if (card.frozen) return decline(402, 'declined', 'card_frozen', 'This card is frozen. Unfreeze it to use it again.');
      return {
        status: 200,
        body: {
          verified: true,
          card: { last4: card.last4, scheme: 'visa' },
          credential: { token: card.token, last4: card.last4, scheme: 'visa', expMonth: 12, expYear: 2030 },
        },
      };
    }
    if (req.method !== 'POST') return undefined;
    // S30: keyed by the chargeback itself, so no Idempotency-Key — asking twice answers the first.
    const reverse = path.match(/^\/chargebacks\/([^/]+)\/reverse$/);
    if (reverse) {
      const cb = chargebacks.get(reverse[1]);
      if (!cb || cb.merchantId !== merchantId) return { status: 404, body: { error: { code: 'not_found', message: 'Chargeback not found' } } };
      if (cb.initiatedBy !== 'cardholder') {
        return { status: 409, body: { error: { code: 'conflict', message: 'Only a chargeback the cardholder started can be reversed.', details: [{ issue: 'chargeback_not_reversible' }] } } };
      }
      cb.reversed = true;
      return { status: 200, body: { chargebackId: cb.id, captureId: cb.captureId, amount: cb.amount, collected: cb.amount, uncollected: '0.00', entryId: randomUUID() } };
    }
    const key = req.headers['idempotency-key'] as string | undefined;
    if (!key) return { status: 400, body: { error: { code: 'validation_error', message: 'Idempotency-Key required' } } };
    const idem = `${merchantId}|${suffix}|${key}`;
    const prior = answers.get(idem);
    if (prior) return prior;

    let out: { status: number; body: unknown };
    if (suffix === 'cardholder-authorize' || suffix === 'authorize') {
      const cit = suffix === 'cardholder-authorize';
      const card = cit ? cards.get(String(b.cardId)) : [...cards.values()].find((c) => c.token === b.token);
      if (!card || (cit && card.userId !== b.userId)) {
        out = { status: 404, body: { error: { code: 'not_found', message: 'Unknown card' } } };
      } else if (card.frozen) {
        out = decline(403, 'forbidden', 'card_frozen', 'This card is frozen.');
      } else if (toMinor(String(b.amount)) > card.available) {
        out = decline(402, 'declined', 'insufficient_funds', 'The card does not have enough money.');
      } else {
        const a: FakeAuthorization = {
          id: randomUUID(),
          merchantId,
          cardId: card.cardId,
          amount: String(b.amount),
          asset: String(b.asset),
          status: cit && toMinor(String(b.amount)) >= threeDsFloor.minor ? 'pending_3ds' : 'approved',
          initiatedBy: cit ? 'cardholder' : 'merchant',
          channel: typeof b.channel === 'string' ? b.channel : 'online',
          challengeId: null,
          captureId: null,
          refunded: 0n,
        };
        if (a.status === 'pending_3ds') a.challengeId = randomUUID();
        else card.available -= toMinor(a.amount);
        auths.set(a.id, a);
        out = {
          status: 200,
          body: {
            authorizationId: a.id,
            status: a.status,
            amount: a.amount,
            asset: a.asset,
            ...(a.challengeId ? { challengeId: a.challengeId, expiresAt: new Date(Date.now() + 600_000).toISOString(), demoCode: '123456' } : {}),
            card: { last4: card.last4, scheme: 'visa' },
            credential: b.storeCredential ? { token: card.token, last4: card.last4, scheme: 'visa', expMonth: 12, expYear: 2030 } : null,
          },
        };
      }
    } else if (suffix === 'capture') {
      const a = auths.get(String(b.authorizationId));
      if (!a || a.merchantId !== merchantId) out = { status: 404, body: { error: { code: 'not_found', message: 'Authorization not found' } } };
      else if (a.status !== 'approved') out = { status: 409, body: { error: { code: 'conflict', message: `Authorization is ${a.status}` } } };
      else {
        a.status = 'captured';
        a.captureId = randomUUID();
        out = { status: 200, body: { captureId: a.captureId, amount: a.amount } };
      }
    } else if (suffix === 'refund') {
      const a = [...auths.values()].find((x) => x.captureId === b.captureId);
      if (!a || a.merchantId !== merchantId) out = { status: 404, body: { error: { code: 'not_found', message: 'Capture not found' } } };
      else if (refuseRefunds.issue) out = decline(422, 'validation_error', refuseRefunds.issue, 'This capture was charged back.');
      else {
        a.refunded += toMinor(String(b.amount));
        const card = [...cards.values()].find((c) => c.cardId === a.cardId)!;
        card.available += toMinor(String(b.amount));
        out = { status: 200, body: { refundId: randomUUID(), captureId: a.captureId, amount: b.amount } };
      }
    } else if (suffix === 'void') {
      const a = auths.get(String(b.authorizationId));
      if (a) a.status = 'voided';
      out = { status: 200, body: { authorizationId: b.authorizationId, status: 'voided' } };
    } else if (suffix === 'chargeback') {
      // P6.8: a lost dispute returned through the network (S20, acquirer-initiated).
      const a = [...auths.values()].find((x) => x.captureId === b.captureId);
      if (!a || a.merchantId !== merchantId) out = { status: 404, body: { error: { code: 'not_found', message: 'Capture not found' } } };
      else if (String(b.reasonCode).length > 10 || String(b.reason).length > 200) {
        out = { status: 400, body: { error: { code: 'validation_error', message: 'reasonCode ≤ 10, reason ≤ 200' } } };
      } else {
        const cb: FakeChargeback = {
          id: randomUUID(),
          merchantId,
          captureId: String(b.captureId),
          amount: String(b.amount),
          initiatedBy: 'acquirer',
          reasonCode: String(b.reasonCode),
          reversed: false,
        };
        chargebacks.set(cb.id, cb);
        const card = [...cards.values()].find((c) => c.cardId === a.cardId)!;
        card.available += toMinor(cb.amount);
        out = { status: 200, body: { chargebackId: cb.id, captureId: cb.captureId, amount: cb.amount, entryId: randomUUID() } };
      }
    } else {
      return undefined;
    }
    answers.set(idem, out);
    return out;
  });

  return {
    ...fake,
    cards,
    auths,
    chargebacks,
    cardholderChargeback: (merchantId, captureId, amount, reasonCode = '13.1') => {
      const cb: FakeChargeback = { id: randomUUID(), merchantId, captureId, amount, initiatedBy: 'cardholder', reasonCode, reversed: false };
      chargebacks.set(cb.id, cb);
      return cb;
    },
    registered,
    threeDsFloor,
    down,
    refuseRefunds,
    approve: (id) => {
      const a = auths.get(id)!;
      a.status = 'approved';
      const card = [...cards.values()].find((c) => c.cardId === a.cardId)!;
      card.available -= toMinor(a.amount);
    },
    decline: (id) => {
      auths.get(id)!.status = 'declined';
    },
    add: (userId, available = 1_000_00n, frozen = false) => {
      const c: FakeCardHolder = {
        cardId: randomUUID(),
        userId,
        token: `tok_${randomUUID().replace(/-/g, '')}`,
        last4: String(1000 + Math.floor(Math.random() * 9000)),
        available,
        frozen,
      };
      cards.set(c.cardId, c);
      return c;
    },
  };
}

export function fund(money: FakeMoney, userId: string, asset: string, minor: bigint): void {
  const code = `LIABILITY:USER:${userId}:${asset}:AVAILABLE`;
  money.balances.set(code, (money.balances.get(code) ?? 0n) + minor);
}

// --- identity-kyc (KYB) -------------------------------------------------------------

const REQUIRED = ['incorporation', 'ubo_declaration', 'director_id'];

export interface FakeCase {
  id: string;
  userId: string;
  merchantId: string;
  name: string;
  status: 'draft' | 'in_review' | 'approved' | 'rejected' | 'more_info';
  reason: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  documents: Array<{ docType: string; qualityOk: boolean; uploadedAt: string }>;
}

export interface FakeKyc extends Fake {
  cases: Map<string, FakeCase>;
  decide: (caseId: string, decision: 'approved' | 'rejected' | 'more_info', reason?: string) => void;
}

/** identity-kyc's `/internal/kyb/*`, with the same refusals the real service makes. */
export async function startFakeKyc(): Promise<FakeKyc> {
  const cases = new Map<string, FakeCase>();
  const view = (c: FakeCase) => ({
    id: c.id,
    status: c.status,
    reason: c.reason,
    submittedAt: c.submittedAt,
    decidedAt: c.decidedAt,
    documents: c.documents,
    requirements: { documents: REQUIRED, requiresLiveness: false },
  });
  const fake = await startFake((req, url, body) => {
    const b = (body ?? {}) as Record<string, string>;
    if (req.method === 'POST' && url.pathname === '/api/v1/internal/kyb/cases') {
      const latest = [...cases.values()].filter((c) => c.merchantId === b.merchantId).pop();
      if (latest && latest.userId !== b.ownerUserId) return { status: 403, body: { message: 'another account' } };
      if (latest && latest.status !== 'rejected') return { status: 200, body: view(latest) };
      const c: FakeCase = {
        id: randomUUID(),
        userId: b.ownerUserId,
        merchantId: b.merchantId,
        name: b.businessName,
        status: 'draft',
        reason: null,
        submittedAt: null,
        decidedAt: null,
        documents: [],
      };
      cases.set(c.id, c);
      return { status: 200, body: view(c) };
    }
    const m = url.pathname.match(/^\/api\/v1\/internal\/kyb\/cases\/([^/]+)(\/documents|\/submit)?$/);
    if (!m) return undefined;
    const c = cases.get(m[1]);
    if (!c) return { status: 404, body: { message: 'Case not found' } };
    if (req.method === 'GET' && !m[2]) return { status: 200, body: view(c) };
    if (b.ownerUserId !== c.userId) return { status: 403, body: { message: 'Case not found for this user' } };
    if (m[2] === '/documents') {
      if (!REQUIRED.includes(b.docType)) return { status: 400, body: { message: `docType must be one of: ${REQUIRED.join(', ')}` } };
      if (!['draft', 'more_info'].includes(c.status)) return { status: 400, body: { message: 'Documents can only be added to an open case' } };
      c.documents = c.documents.filter((d) => d.docType !== b.docType);
      c.documents.push({ docType: b.docType, qualityOk: !b.storageKey.includes('blurry'), uploadedAt: new Date().toISOString() });
      return { status: 200, body: view(c) };
    }
    if (m[2] === '/submit') {
      const missing = REQUIRED.filter((t) => !c.documents.some((d) => d.docType === t));
      if (missing.length) return { status: 400, body: { message: `Required documents are missing: ${missing.join(', ')}` } };
      if (!['draft', 'more_info'].includes(c.status)) return { status: 400, body: { message: 'not submittable' } };
      c.status = 'in_review';
      c.submittedAt = new Date().toISOString();
      return { status: 200, body: view(c) };
    }
    return undefined;
  });
  return {
    ...fake,
    cases,
    decide: (caseId, decision, reason) => {
      const c = cases.get(caseId)!;
      c.status = decision;
      c.reason = reason ?? null;
      c.decidedAt = new Date().toISOString();
    },
  };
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

// --- Object storage (P6.8 dispute evidence) ------------------------------------------------------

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
let shared: MerchantHandleDb | null = null;

/** The database the running stack uses. */
const STACK_DATABASE = 'finfusion';
/** This suite's own. */
const TEST_DATABASE = 'finfusion_merchant_test';

/**
 * The suite runs in **its own database** (P6.7), not the stack's.
 *
 * Every live payment these tests make is posted to a fake ledger. In the
 * shared database those rows outlived the run, indistinguishable from real
 * ones, and the running service's jobs acted on them — reminders for test
 * invoices, renewals of test subscriptions (`docs/known-gaps.md`, "The
 * integration suite shares the live database"). Settlement made it untenable:
 * the real settlement job would try to settle every test payment against the
 * real ledger, which has never heard of it. The merchant schema references
 * nothing outside itself, so a separate database costs one `CREATE DATABASE`.
 *
 * `MERCHANT_TEST_DATABASE_URL` overrides it; otherwise it is the stack's URL
 * with the database name swapped.
 */
async function testDatabaseUrl(): Promise<string> {
  if (process.env.MERCHANT_TEST_DATABASE_URL) return process.env.MERCHANT_TEST_DATABASE_URL;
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
 * Refuse to run against the stack's own database while the merchant service is
 * up: its jobs sync KYB and drain the outbox on rows these tests create —
 * card-issuing's harness explains the cost of learning that from a confusing
 * red run. In the suite's own database (the default) the two never meet.
 */
async function assertServiceStopped(url: string): Promise<void> {
  if (new URL(url).pathname.replace(/^\//, '') !== STACK_DATABASE) return;
  if (process.env.ALLOW_TESTS_WITH_STACK_UP === '1') return;
  const { createConnection } = await import('node:net');
  const listening = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 3009 })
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
      '\n\n  The merchant service is running on :3009 and shares this database.\n' +
        '  Stop it first:  powershell -File scripts\\stop-services.ps1\n' +
        '  Override (not advised):  ALLOW_TESTS_WITH_STACK_UP=1\n',
    );
  }
}

export async function merchantDb(): Promise<MerchantHandleDb> {
  if (shared) return shared;
  const url = await testDatabaseUrl();
  await assertServiceStopped(url);
  process.env.INTERNAL_API_KEY ??= 'dev-internal-key';
  shared = createDatabase(schema, { url, schema: 'merchant' });
  await runMigrations(shared.client, 'merchant', migrationsDir);
  return shared;
}

export async function closeMerchantDb(): Promise<void> {
  await shared?.client.end();
  shared = null;
}
