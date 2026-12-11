import { describe, expect, it } from 'vitest';
import { Topics } from '@finfusion/events';
import { INVITABLE_ROLES, PERMISSIONS, ROLE_PERMISSIONS, can, canAssign } from '../access/rbac.js';
import { MEMBER_ROLES } from '../db/schema.js';
import { MERCHANT_ALERTS, alertForTopic, prefsFor, wants } from '../team/notification-prefs.js';
import { kybChecklist, kybStatusFor } from '../merchants/merchants.service.js';
import { stringVars } from '../events/outbox.relay.js';
import { enqueueEvent } from '../events/outbox.js';

describe('RBAC', () => {
  it('gives the owner every permission and nobody else the withdrawal', () => {
    expect([...ROLE_PERMISSIONS.owner].sort()).toEqual([...PERMISSIONS].sort());
    for (const role of MEMBER_ROLES.filter((r) => r !== 'owner')) {
      expect(can(role, 'balance:withdraw'), role).toBe(false);
    }
  });

  it('keeps a cashier from refunding — a cashier who can refund can pay themselves', () => {
    expect(can('cashier', 'pos:operate')).toBe(true);
    expect(can('cashier', 'payments:refund')).toBe(false);
    expect(can('cashier', 'finance:read')).toBe(false);
  });

  it('gives a viewer every read and no write', () => {
    for (const p of ROLE_PERMISSIONS.viewer) expect(p.endsWith(':read'), p).toBe(true);
    expect(can('viewer', 'developers:manage')).toBe(false);
  });

  it('only ever grants permissions that exist', () => {
    for (const role of MEMBER_ROLES) {
      for (const p of ROLE_PERMISSIONS[role]) expect(PERMISSIONS, `${role}: ${p}`).toContain(p);
    }
  });

  it('never lets anyone grant or take ownership', () => {
    for (const actor of MEMBER_ROLES) {
      expect(canAssign(actor, 'owner'), actor).toBe(false);
      expect(canAssign(actor, 'viewer', 'owner'), actor).toBe(false);
    }
    expect(INVITABLE_ROLES).not.toContain('owner');
  });

  it('lets only the owner appoint or remove an admin', () => {
    expect(canAssign('owner', 'admin')).toBe(true);
    expect(canAssign('admin', 'admin')).toBe(false);
    expect(canAssign('admin', 'viewer', 'admin')).toBe(false);
    expect(canAssign('owner', 'viewer', 'admin')).toBe(true);
  });

  it('lets an admin manage everyone below admin, and nobody without team:manage manage anyone', () => {
    expect(canAssign('admin', 'finance', 'support')).toBe(true);
    for (const role of ['developer', 'finance', 'support', 'cashier', 'viewer'] as const) {
      expect(canAssign(role, 'viewer'), role).toBe(false);
    }
  });
});

describe('the KYB checklist', () => {
  const complete = {
    legalName: 'Chai and Co (Private) Limited',
    businessType: 'company' as const,
    mcc: '5812',
    supportEmail: 'help@chai.example',
    statementDescriptor: 'CHAI AND CO',
    website: 'https://chai.example',
    description: null,
  };
  const owners = [{ ownershipPct: 60, isDirector: true }, { ownershipPct: 40, isDirector: false }];
  const docs = ['incorporation', 'ubo_declaration', 'director_id'].map((docType) => ({ docType, qualityOk: true }));

  it('is complete with details, owners and three readable documents', () => {
    expect(kybChecklist(complete, owners, docs)).toEqual({ details: [], owners: [], documents: [], complete: true });
  });

  it('names every missing detail, and accepts a description in place of a website', () => {
    const r = kybChecklist({ ...complete, legalName: null, mcc: null, website: null }, owners, docs);
    expect(r.details).toEqual(['legalName', 'mcc', 'website']);
    expect(kybChecklist({ ...complete, website: null, description: 'Tea shop' }, owners, docs).details).toEqual([]);
  });

  it('refuses no owners, more than 100%, and nobody marked as a director', () => {
    expect(kybChecklist(complete, [], docs).owners).toHaveLength(1);
    expect(kybChecklist(complete, [{ ownershipPct: 70, isDirector: true }, { ownershipPct: 40, isDirector: false }], docs).owners[0]).toMatch(/110%/);
    expect(kybChecklist(complete, [{ ownershipPct: 100, isDirector: false }], docs).owners[0]).toMatch(/director/);
  });

  it('counts an unreadable document as missing', () => {
    const blurry = docs.map((d) => (d.docType === 'director_id' ? { ...d, qualityOk: false } : d));
    expect(kybChecklist(complete, owners, blurry).documents).toEqual(['director_id']);
  });

  it('reads identity-kyc’s unused `pending` as in review', () => {
    expect(kybStatusFor('pending')).toBe('in_review');
    expect(kybStatusFor('approved')).toBe('approved');
  });
});

describe('merchant alerts', () => {
  it('covers each alerting topic exactly once', () => {
    const topics = MERCHANT_ALERTS.flatMap((a) => a.topics);
    expect(new Set(topics).size).toBe(topics.length);
    expect(alertForTopic(Topics.merchant.onboarded)?.key).toBe('kyb.updated');
  });

  it('never offers an alert a role could not see, whatever the preference says', () => {
    const settlement = MERCHANT_ALERTS.find((a) => a.key === 'settlement.completed')!;
    expect(wants('cashier', settlement, new Map([['settlement.completed', true]]))).toBe(false);
    expect(prefsFor('cashier', new Map()).map((p) => p.key)).not.toContain('settlement.completed');
  });

  it('uses the role default until the person overrides it', () => {
    const payment = MERCHANT_ALERTS.find((a) => a.key === 'payment.succeeded')!;
    expect(wants('owner', payment, new Map())).toBe(true);
    expect(wants('owner', payment, new Map([['payment.succeeded', false]]))).toBe(false);
    expect(wants('viewer', payment, new Map())).toBe(false);
    expect(wants('viewer', payment, new Map([['payment.succeeded', true]]))).toBe(true);
  });

  it('shows each person the default beside their choice', () => {
    const grid = prefsFor('finance', new Map([['payment.succeeded', false]]));
    expect(grid.find((p) => p.key === 'payment.succeeded')).toMatchObject({ enabled: false, default: true });
  });
});

describe('template variables', () => {
  it('renders booleans and numbers as words a person reads, and drops nulls', () => {
    expect(stringVars({ a: true, b: false, n: 3, s: 'x', z: null, role: 'cashier' })).toEqual({
      a: 'yes',
      b: 'no',
      n: '3',
      s: 'x',
      role: 'cashier',
    });
  });
});

describe('enqueueEvent', () => {
  function recorder() {
    const rows: unknown[] = [];
    const tx = { insert: () => ({ values: async (v: unknown) => void rows.push(v) }) } as never;
    return { rows, tx };
  }

  it('writes a contract-valid event', async () => {
    const { rows, tx } = recorder();
    await enqueueEvent(tx, Topics.merchant.onboarded, 'agg', {
      merchantId: '11111111-1111-4111-8111-111111111111',
      ownerUserId: 'u1',
      businessName: 'Chai',
      country: 'PK',
      kybCaseId: '22222222-2222-4222-8222-222222222222',
    });
    expect(rows).toHaveLength(1);
  });

  it('refuses one that breaks its contract, naming the field, and writes nothing', async () => {
    const { rows, tx } = recorder();
    await expect(
      enqueueEvent(tx, Topics.merchant.onboarded, 'agg', { merchantId: 'not-a-uuid', ownerUserId: 'u1' }),
    ).rejects.toThrow(/violates its contract.*merchantId/);
    expect(rows).toHaveLength(0);
  });

  it('refuses a payment whose parts do not add up', async () => {
    const { tx } = recorder();
    await expect(
      enqueueEvent(tx, Topics.merchant.paymentSucceeded, 'agg', {
        paymentId: '11111111-1111-4111-8111-111111111111',
        merchantId: '11111111-1111-4111-8111-111111111111',
        merchantName: 'Chai',
        ownerUserId: 'u1',
        customerUserId: 'u2',
        method: 'wallet',
        source: 'checkout',
        asset: 'USD',
        amount: '100.00',
        fee: '1.50',
        reserve: '10.00',
        net: '88.00',
        entryId: '11111111-1111-4111-8111-111111111111',
        checkoutSessionId: null,
        orderReference: null,
      }),
    ).rejects.toThrow(/fee \+ reserve \+ net/);
  });
});
