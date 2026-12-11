import { UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { MerchantsController } from '../merchants/merchants.controller.js';
import type { MerchantsService } from '../merchants/merchants.service.js';
import { MyInvitesController, TeamController } from '../team/team.controller.js';
import type { TeamService } from '../team/team.service.js';
import { MEMBER_ROLES } from '../db/schema.js';
import { ApiKeysController } from '../api-keys/api-keys.controller.js';
import type { ApiKeysService } from '../api-keys/api-keys.service.js';
import { API_PERMISSIONS } from '../api-keys/api-permissions.js';

describe('API keys controller', () => {
  function api() {
    const svc = {
      list: vi.fn().mockResolvedValue([{ id: 'k1' }]),
      create: vi.fn().mockResolvedValue({ id: 'k1', secret: 'ffs_test_x' }),
      update: vi.fn().mockResolvedValue({ id: 'k1' }),
      rotate: vi.fn().mockResolvedValue({ id: 'k2', secret: 'ffs_test_y' }),
      revoke: vi.fn().mockResolvedValue({ id: 'k1', status: 'revoked' }),
    };
    return { ctl: new ApiKeysController(svc as unknown as ApiKeysService), svc };
  }
  const stepped = { sub: 'user-1', stepUp: true } as AuthUser;

  it('passes the step-up claim through, because a live key depends on it', async () => {
    const { ctl, svc } = api();
    const dto = { name: 'Live', mode: 'live' as const, permissions: ['payments:read' as const] };
    await ctl.create(stepped, 'm-1', dto);
    await ctl.rotate(stepped, 'm-1', 'k1', { graceHours: 0 });
    expect(svc.create).toHaveBeenCalledWith('m-1', { sub: 'user-1', stepUp: true }, dto);
    expect(svc.rotate).toHaveBeenCalledWith('m-1', { sub: 'user-1', stepUp: true }, 'k1', { graceHours: 0 });
  });

  it('keeps merchant, caller and key in their places, and lists in the envelope', async () => {
    const { ctl, svc } = api();
    await ctl.update(stepped, 'm-1', 'k1', { name: 'Renamed' });
    await ctl.revoke(stepped, 'm-1', 'k1');
    expect(svc.update).toHaveBeenCalledWith('m-1', 'user-1', 'k1', { name: 'Renamed' });
    expect(svc.revoke).toHaveBeenCalledWith('m-1', 'user-1', 'k1');
    expect((await ctl.list(stepped, 'm-1')).meta).toMatchObject({ hasMore: false });
  });

  it('describes every permission, the presets, and the signing rules', () => {
    const { ctl } = api();
    const info = ctl.permissions();
    expect(info.permissions).toEqual(API_PERMISSIONS);
    expect(Object.keys(info.presets)).toEqual(['full', 'checkout', 'read_only']);
    expect(info.signing).toEqual({ toleranceSeconds: 300, rateLimitPerMinute: 600 });
  });

  it('refuses a request with no subject', () => {
    const { ctl } = api();
    expect(() => ctl.revoke(undefined, 'm-1', 'k1')).toThrow(UnauthorizedException);
  });
});

/**
 * The controllers, tested as the thin wiring they are — card-issuing's
 * `cards.controller.spec.ts` names the three things worth it: the doc-12 list
 * envelope, the missing-subject 401, and argument order on methods that take
 * two ids (a swapped merchant id and user id type-checks and fails as a 404).
 * What the services *do* is proven against Postgres in the `.int` suites.
 */

const user = { sub: 'user-1' } as AuthUser;
const M = 'merchant-1';

function merchantsApi() {
  const svc = {
    create: vi.fn().mockResolvedValue({ id: M }),
    listMine: vi.fn().mockResolvedValue([{ id: M }, { id: 'merchant-2' }]),
    view: vi.fn().mockResolvedValue({ id: M }),
    update: vi.fn().mockResolvedValue({ id: M }),
    setUbos: vi.fn().mockResolvedValue([{ id: 'u' }]),
    kyb: vi.fn().mockResolvedValue({ status: 'draft' }),
    addKybDocument: vi.fn().mockResolvedValue({ status: 'draft' }),
    submitKyb: vi.fn().mockResolvedValue({ status: 'in_review' }),
  };
  return { api: new MerchantsController(svc as unknown as MerchantsService), svc };
}

function teamApi() {
  const svc = {
    members: vi.fn().mockResolvedValue([{ userId: 'user-1' }]),
    changeRole: vi.fn().mockResolvedValue([{ userId: 'user-2' }]),
    remove: vi.fn().mockResolvedValue({ removed: 'user-2' }),
    pendingInvites: vi.fn().mockResolvedValue([]),
    invite: vi.fn().mockResolvedValue({ id: 'inv-1' }),
    revokeInvite: vi.fn().mockResolvedValue({ revoked: 'inv-1' }),
    prefs: vi.fn().mockResolvedValue([{ key: 'payment.succeeded' }]),
    setPrefs: vi.fn().mockResolvedValue([{ key: 'payment.succeeded' }]),
    auditTrail: vi.fn().mockResolvedValue({ data: [], meta: { nextCursor: null, hasMore: false } }),
    myInvites: vi.fn().mockResolvedValue([{ id: 'inv-1' }]),
    accept: vi.fn().mockResolvedValue({ merchantId: M }),
    decline: vi.fn().mockResolvedValue({ declined: 'inv-1' }),
  };
  return {
    team: new TeamController(svc as unknown as TeamService),
    mine: new MyInvitesController(svc as unknown as TeamService),
    svc,
  };
}

describe('merchants controller', () => {
  it('wraps every list in data + meta', async () => {
    const { api } = merchantsApi();
    for (const res of [await api.list(user), await api.owners(user, M, { ubos: [] }), api.roles()]) {
      expect(res).toHaveProperty('data');
      expect(res.meta).toMatchObject({ hasMore: false, nextCursor: null });
    }
  });

  it('describes every role, and marks only non-owners invitable', () => {
    const { api } = merchantsApi();
    const { data } = api.roles();
    expect(data.map((r) => r.role)).toEqual([...MEMBER_ROLES]);
    expect(data.find((r) => r.role === 'owner')!.invitable).toBe(false);
    expect(data.filter((r) => r.invitable)).toHaveLength(MEMBER_ROLES.length - 1);
  });

  it('passes the merchant id first and the caller second, everywhere', async () => {
    const { api, svc } = merchantsApi();
    await api.view(user, M);
    await api.update(user, M, { displayName: 'X' });
    await api.kyb(user, M);
    await api.document(user, M, { docType: 'incorporation', storageKey: 'k/inc.pdf' });
    await api.submit(user, M);
    await api.create(user, { displayName: 'Shop', country: 'PK' });
    expect(svc.view).toHaveBeenCalledWith(M, 'user-1');
    expect(svc.update).toHaveBeenCalledWith(M, 'user-1', { displayName: 'X' });
    expect(svc.kyb).toHaveBeenCalledWith(M, 'user-1');
    expect(svc.addKybDocument).toHaveBeenCalledWith(M, 'user-1', 'incorporation', 'k/inc.pdf');
    expect(svc.submitKyb).toHaveBeenCalledWith(M, 'user-1');
    expect(svc.create).toHaveBeenCalledWith('user-1', { displayName: 'Shop', country: 'PK' });
  });

  it('refuses a request whose token has no subject', () => {
    const { api } = merchantsApi();
    expect(() => api.view(undefined, M)).toThrow(UnauthorizedException);
    expect(() => api.create({} as AuthUser, { displayName: 'X', country: 'PK' })).toThrow(UnauthorizedException);
  });
});

describe('team controllers', () => {
  it('wraps every list in data + meta', async () => {
    const { team, mine } = teamApi();
    const lists = [
      await team.members(user, M),
      await team.changeRole(user, M, 'user-2', { role: 'viewer' }),
      await team.invites(user, M),
      await team.prefs(user, M),
      await team.setPrefs(user, M, { prefs: [{ key: 'payment.succeeded', enabled: false }] }),
      await mine.mine(user),
    ];
    for (const res of lists) expect(res.meta).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it('keeps the merchant, the caller and the target in their places', async () => {
    const { team, mine, svc } = teamApi();
    await team.changeRole(user, M, 'user-2', { role: 'finance' });
    await team.remove(user, M, 'user-2');
    await team.invite(user, M, { handle: '@bilal', role: 'cashier' });
    await team.revoke(user, M, 'inv-1');
    await team.audit(user, M, 'cursor', '10');
    await mine.accept(user, 'inv-1');
    await mine.decline(user, 'inv-1');
    expect(svc.changeRole).toHaveBeenCalledWith(M, 'user-1', 'user-2', 'finance');
    expect(svc.remove).toHaveBeenCalledWith(M, 'user-1', 'user-2');
    expect(svc.invite).toHaveBeenCalledWith(M, 'user-1', '@bilal', 'cashier');
    expect(svc.revokeInvite).toHaveBeenCalledWith(M, 'user-1', 'inv-1');
    expect(svc.auditTrail).toHaveBeenCalledWith(M, 'user-1', 'cursor', '10');
    expect(svc.accept).toHaveBeenCalledWith('user-1', 'inv-1');
    expect(svc.decline).toHaveBeenCalledWith('user-1', 'inv-1');
  });

  it('refuses a request whose token has no subject', () => {
    const { team, mine } = teamApi();
    expect(() => team.remove(undefined, M, 'user-2')).toThrow(UnauthorizedException);
    expect(() => mine.accept(undefined, 'inv-1')).toThrow(UnauthorizedException);
  });
});
