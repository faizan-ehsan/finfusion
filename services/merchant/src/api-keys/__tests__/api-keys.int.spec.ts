import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { MerchantAccess } from '../../access/merchant-access.service.js';
import { KycClient } from '../../clients/kyc.client.js';
import { MoneyClient } from '../../clients/money.client.js';
import { apiKeys, apiRequestNonces, merchantMembers, merchants } from '../../db/schema.js';
import { MerchantsService } from '../../merchants/merchants.service.js';
import { ApiKeysService, type ApiPrincipal } from '../api-keys.service.js';
import { ErrorCode } from '@finfusion/dto';
import { ApiKeyGuard, FAILED_AUTH_PER_MINUTE_PER_IP, RequiresApiPermission } from '../api-key.guard.js';
import { MerchantApiAccountController } from '../api-keys.controller.js';
import { signRequest } from '../signing.js';
import {
  closeMerchantDb,
  merchantDb,
  newId,
  startFakeKyc,
  startFakeMoney,
  type FakeKyc,
  type FakeMoney,
  type MerchantHandleDb,
} from '../../__tests__/integration/harness.js';

let db: MerchantHandleDb;
let money: FakeMoney;
let kyc: FakeKyc;
let merchantsSvc: MerchantsService;
let keys: ApiKeysService;
let guard: ApiKeyGuard;

beforeAll(async () => {
  [money, kyc] = await Promise.all([startFakeMoney(), startFakeKyc()]);
  process.env.MONEY_SERVICE_URL = money.url;
  process.env.KYC_SERVICE_URL = kyc.url;
  db = await merchantDb();
  const access = new MerchantAccess(db);
  merchantsSvc = new MerchantsService(db, access, new MoneyClient(), new KycClient());
  keys = new ApiKeysService(db, access);
  guard = new ApiKeyGuard(keys, new Reflector());
}, 60_000);

afterAll(async () => {
  await Promise.all([money.close(), kyc.close()]);
  await closeMerchantDb();
});

async function shop(opts: { live?: boolean } = {}) {
  const owner = newId();
  const m = await merchantsSvc.create(owner, { displayName: 'Keys & Co', country: 'PK' });
  if (opts.live) {
    await db.db
      .update(merchants)
      .set({ kybStatus: 'approved', kybCaseId: newId(), kybDecidedAt: new Date(), liveEnabledAt: new Date() })
      .where(eq(merchants.id, m.id));
  }
  return { owner, id: m.id };
}

/** A route that needs `refunds:write`, to exercise the permission check. */
class RefundsRoute {
  @RequiresApiPermission('refunds:write')
  refund() {}
  open() {}
}

function signed(
  key: { keyId: string; secret: string },
  opts: { method?: string; path?: string; body?: string; ts?: number; nonce?: string; secret?: string; ip?: string; forwarded?: string } = {},
) {
  const method = opts.method ?? 'GET';
  const path = opts.path ?? '/api/v1/merchant-api/account';
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const body = opts.body === undefined ? undefined : Buffer.from(opts.body);
  const nonce = opts.nonce ?? `n_${newId().replace(/-/g, '')}`;
  const headers: Record<string, string> = {
    'x-ff-key': key.keyId,
    'x-ff-timestamp': ts,
    'x-ff-nonce': nonce,
    'x-ff-signature': signRequest(opts.secret ?? key.secret, ts, nonce, method, path, body),
    ...(opts.forwarded ? { 'x-forwarded-for': opts.forwarded } : {}),
  };
  return {
    method,
    originalUrl: path,
    rawBody: body,
    headers,
    header: (name: string) => headers[name.toLowerCase()],
    socket: { remoteAddress: opts.ip ?? '127.0.0.1' },
  } as unknown as Record<string, unknown>;
}

function context(req: Record<string, unknown>, handler: keyof RefundsRoute = 'open') {
  const headersOut: Record<string, unknown> = {};
  const res = { setHeader: (k: string, v: unknown) => (headersOut[k] = v) };
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    getHandler: () => RefundsRoute.prototype[handler],
    getClass: () => RefundsRoute,
  } as unknown as ExecutionContext;
  return { ctx, headersOut, req };
}

async function pass(req: Record<string, unknown>, handler: keyof RefundsRoute = 'open') {
  const c = context(req, handler);
  await guard.canActivate(c.ctx);
  return { principal: c.req.apiPrincipal as ApiPrincipal, headers: c.headersOut };
}

async function refusal(req: Record<string, unknown>, handler: keyof RefundsRoute = 'open') {
  try {
    await guard.canActivate(context(req, handler).ctx);
  } catch (e) {
    const err = e as { code: string; message: string; details?: Array<{ issue: string }> };
    return { code: err.code, issue: err.details?.[0]?.issue, message: err.message };
  }
  throw new Error('expected a refusal');
}

describe('issuing keys in the portal', () => {
  it('returns the secret once, and never again', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'Backend', mode: 'test', permissions: ['payments:read'] });
    expect(key.keyId).toMatch(/^ffk_test_[A-Za-z0-9]{24}$/);
    expect(key.secret).toMatch(/^ffs_test_[A-Za-z0-9]{40}$/);
    expect(key.secretHint).toBe(`ffs_test_…${key.secret.slice(-4)}`);

    const listed = await keys.list(s.id, s.owner);
    expect(JSON.stringify(listed)).not.toContain(key.secret);
    const [row] = await db.db.select().from(apiKeys).where(eq(apiKeys.id, key.id));
    expect(row.secretEnc).not.toContain(key.secret.slice(9));
  });

  it('keeps live keys behind verification and a step-up', async () => {
    const unverified = await shop();
    await expect(
      keys.create(unverified.id, { sub: unverified.owner, stepUp: true }, { name: 'Live', mode: 'live', permissions: ['payments:read'] }),
    ).rejects.toMatchObject({ code: 'kyb_required' });

    const verified = await shop({ live: true });
    await expect(
      keys.create(verified.id, { sub: verified.owner }, { name: 'Live', mode: 'live', permissions: ['payments:read'] }),
    ).rejects.toMatchObject({ code: 'step_up_required' });
    const live = await keys.create(verified.id, { sub: verified.owner, stepUp: true }, { name: 'Live', mode: 'live', permissions: ['payments:read'] });
    expect(live.keyId).toMatch(/^ffk_live_/);
  });

  it('refuses a malformed allowlist entry, naming it', async () => {
    const s = await shop();
    await expect(
      keys.create(s.id, { sub: s.owner }, { name: 'X', mode: 'test', permissions: ['payments:read'], ipAllowlist: ['10.0.0.300'] }),
    ).rejects.toThrow(/"10.0.0.300"/);
  });

  it('is for developers: a finance teammate may not see or make keys', async () => {
    const s = await shop();
    const finance = newId();
    await db.db.insert(merchantMembers).values({ merchantId: s.id, userId: finance, role: 'finance', invitedBy: s.owner });
    await expect(keys.list(s.id, finance)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('signed requests', () => {
  it('lets a correctly signed request through, as the right merchant and mode', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    const { principal, headers } = await pass(signed(key));
    expect(principal).toMatchObject({ keyId: key.keyId, mode: 'test' });
    expect(principal.merchant.id).toBe(s.id);
    expect(headers['x-ff-mode']).toBe('test');
    expect(new MerchantApiAccountController().account(principal)).toMatchObject({ merchantId: s.id, mode: 'test' });
  });

  it('verifies a POST over the exact body bytes', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['refunds:write'] });
    const body = '{"paymentId":"p1","amount":"40.00"}';
    await pass(signed(key, { method: 'POST', path: '/api/v1/merchant-api/refunds', body }), 'refund');

    // The same signature over a different amount.
    const tampered = signed(key, { method: 'POST', path: '/api/v1/merchant-api/refunds', body });
    (tampered as { rawBody: Buffer }).rawBody = Buffer.from('{"paymentId":"p1","amount":"400.00"}');
    expect(await refusal(tampered, 'refund')).toMatchObject({ code: 'unauthenticated', issue: 'bad_signature' });
  });

  it('refuses the wrong secret, a stale clock, a replay and a missing header — each by name', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    expect(await refusal(signed(key, { secret: 'ffs_test_wrong' }))).toMatchObject({ issue: 'bad_signature' });
    expect(await refusal(signed(key, { ts: Math.floor(Date.now() / 1000) - 3600 }))).toMatchObject({ issue: 'stale' });

    const once = signed(key);
    await pass(once);
    expect(await refusal(once)).toMatchObject({ issue: 'replayed' });

    // Two identical reads in the same second, each with its own nonce — a poll,
    // a retry — are both legitimate. Keying replays on the signature refused
    // the second; the live walk found it.
    const ts = Math.floor(Date.now() / 1000);
    await pass(signed(key, { ts }));
    await pass(signed(key, { ts }));

    const bare = signed(key);
    delete (bare.headers as Record<string, string>)['x-ff-signature'];
    expect(await refusal(bare)).toMatchObject({ issue: 'missing_signature' });
    expect(await refusal(signed({ keyId: 'ffk_test_' + 'Z'.repeat(24), secret: 'x' }))).toMatchObject({ issue: 'unknown_key' });
  });

  it('enforces the route’s permission', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'Read', mode: 'test', permissions: ['payments:read'] });
    expect(await refusal(signed(key), 'refund')).toMatchObject({ code: 'forbidden', message: expect.stringMatching(/refunds:write/) });
  });

  it('enforces the IP allowlist on the gateway-appended address', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, {
      name: 'Locked',
      mode: 'test',
      permissions: ['payments:read'],
      ipAllowlist: ['203.0.113.0/24'],
    });
    await pass(signed(key, { forwarded: '203.0.113.50' }));
    expect(await refusal(signed(key, { forwarded: '198.51.100.1' }))).toMatchObject({ code: 'forbidden', issue: 'ip_not_allowed' });
    // Forging the header on a direct connection does not help.
    expect(await refusal(signed(key, { ip: '198.51.100.1', forwarded: '203.0.113.50' }))).toMatchObject({ issue: 'ip_not_allowed' });
  });

  it('limits failed attempts per address — the path the per-key limit cannot see — and only that address', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    // Its own guard: the shared one has counted this suite's refusals from 127.0.0.1.
    const fresh = new ApiKeyGuard(keys, new Reflector());
    const attempt = async (req: Record<string, unknown>) => {
      try {
        await fresh.canActivate(context(req).ctx);
        return 'ok';
      } catch (e) {
        return (e as { code: string }).code;
      }
    };
    for (let i = 0; i < FAILED_AUTH_PER_MINUTE_PER_IP; i++) {
      expect(await attempt(signed(key, { secret: 'ffs_test_wrong', forwarded: '192.0.2.77' }))).toBe(ErrorCode.UNAUTHENTICATED);
    }
    // Over the line, the address waits — refused before a key is looked up.
    expect(await attempt(signed(key, { forwarded: '192.0.2.77' }))).toBe(ErrorCode.RATE_LIMITED);
    // A different address, the same key, is unaffected.
    expect(await attempt(signed(key, { forwarded: '192.0.2.78' }))).toBe('ok');
  });

  it('stops a revoked key at once, and a suspended merchant’s keys too', async () => {
    const s = await shop();
    const key = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    await keys.revoke(s.id, s.owner, key.id);
    expect(await refusal(signed(key))).toMatchObject({ issue: 'revoked' });

    const t = await shop();
    const other = await keys.create(t.id, { sub: t.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    await db.db.update(merchants).set({ status: 'suspended' }).where(eq(merchants.id, t.id));
    expect(await refusal(signed(other))).toMatchObject({ code: 'forbidden', issue: 'merchant_inactive' });
  });
});

describe('rotation', () => {
  it('keeps the old secret working through its grace period, with the new one working at once', async () => {
    const s = await shop();
    const old = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'], ipAllowlist: ['127.0.0.1'] });
    const fresh = await keys.rotate(s.id, { sub: s.owner }, old.id, { graceHours: 24 });
    expect(fresh).toMatchObject({ name: 'B', permissions: ['payments:read'], ipAllowlist: ['127.0.0.1'] });
    expect(fresh.secret).not.toBe(old.secret);
    await pass(signed(old));
    await pass(signed(fresh));
    expect((await keys.list(s.id, s.owner)).find((k) => k.id === old.id)?.status).toBe('rotating');
    await expect(keys.rotate(s.id, { sub: s.owner }, old.id, {})).rejects.toThrow(/already been rotated/);
  });

  it('retires the old secret immediately when it may have leaked', async () => {
    const s = await shop();
    const old = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    await keys.rotate(s.id, { sub: s.owner }, old.id, { compromised: true });
    expect(await refusal(signed(old))).toMatchObject({ issue: 'revoked' });
  });

  it('expires a rotated key when its grace period ends', async () => {
    const s = await shop();
    const old = await keys.create(s.id, { sub: s.owner }, { name: 'B', mode: 'test', permissions: ['payments:read'] });
    await keys.rotate(s.id, { sub: s.owner }, old.id, { graceHours: 1 });
    await db.db.execute(sql`UPDATE merchant.api_keys SET expires_at = now() - interval '1 second' WHERE id = ${old.id}`);
    expect(await refusal(signed(old))).toMatchObject({ issue: 'expired' });
    expect((await keys.list(s.id, s.owner)).find((k) => k.id === old.id)?.status).toBe('expired');
  });
});

describe('housekeeping and the database', () => {
  it('forgets nonces once a request that old would be stale anyway', async () => {
    await db.db.insert(apiRequestNonces).values({ nonceHash: `old-${newId()}`, apiKeyId: newId(), seenAt: new Date(Date.now() - 3_600_000) });
    expect(await keys.sweepNonces()).toBeGreaterThanOrEqual(1);
  });

  it('refuses a plaintext secret, and a key id whose prefix lies about its mode', async () => {
    const s = await shop();
    const base = {
      merchantId: s.id,
      name: 'X',
      secretIv: 'iv',
      secretTag: 'tag',
      secretLast4: 'abcd',
      permissions: ['payments:read'],
      createdBy: s.owner,
    };
    await expect(
      db.db.insert(apiKeys).values({ ...base, mode: 'test', keyId: 'ffk_test_' + 'A'.repeat(24), secretEnc: 'ffs_test_plain' }),
    ).rejects.toThrow();
    await expect(
      db.db.insert(apiKeys).values({ ...base, mode: 'test', keyId: 'ffk_live_' + 'B'.repeat(24), secretEnc: 'Y2lwaGVy' }),
    ).rejects.toThrow();
  });
});
