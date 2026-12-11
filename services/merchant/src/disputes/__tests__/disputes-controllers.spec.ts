import { describe, expect, it, vi } from 'vitest';
import {
  AdminDisputesController,
  CustomerDisputesController,
  DisputesApiController,
  DisputesInternalController,
  DisputesPortalController,
} from '../disputes.controller.js';

/**
 * The controllers are thin, and what they decide is who may: each route asks
 * for the permission it names, scopes the dispute to the business (or the
 * customer) before acting on it, and hands the service exactly what it was
 * sent. Checked against stand-ins so a route that asks for the wrong
 * permission fails a test rather than a review.
 */

const merchant = { id: 'm1', ownerUserId: 'u1' };
const user = { sub: 'u1', stepUp: false } as never;
const dispute = { id: 'd1', state: 'open' };
const file = { body: Buffer.from('%PDF-1.4'), filename: 'proof.pdf', contentType: 'application/pdf' };

function service() {
  return {
    list: vi.fn().mockResolvedValue({ data: [], meta: {} }),
    summary: vi.fn().mockResolvedValue({ data: [] }),
    openTest: vi.fn().mockResolvedValue({ id: 'd1' }),
    getForMerchant: vi.fn().mockResolvedValue({ id: 'd1' }),
    rowFor: vi.fn().mockResolvedValue(dispute),
    file: vi.fn().mockResolvedValue(file),
    addMessage: vi.fn().mockResolvedValue(dispute),
    addFile: vi.fn().mockResolvedValue(dispute),
    submit: vi.fn().mockResolvedValue(dispute),
    accept: vi.fn().mockResolvedValue(dispute),
    decide: vi.fn().mockResolvedValue(dispute),
    withdraw: vi.fn().mockResolvedValue(dispute),
    forMerchant: vi.fn().mockResolvedValue({ id: 'd1', viewer: 'merchant' }),
    forCustomer: vi.fn().mockResolvedValue({ id: 'd1', viewer: 'customer' }),
    forPlatform: vi.fn().mockResolvedValue({ id: 'd1', viewer: 'platform' }),
    openByCustomer: vi.fn().mockResolvedValue({ id: 'd1' }),
    mine: vi.fn().mockResolvedValue({ data: [] }),
    myPayments: vi.fn().mockResolvedValue({ data: [] }),
    myPayment: vi.fn().mockResolvedValue({ id: 'p1' }),
    adminQueue: vi.fn().mockResolvedValue({ data: [] }),
    intakeChargeback: vi.fn().mockResolvedValue({ disputeId: 'd1', opened: true }),
    assertReviewer: vi.fn().mockResolvedValue(undefined),
  };
}

function portal() {
  const access = { require: vi.fn().mockResolvedValue({ merchant }) };
  const svc = service();
  return { ctl: new DisputesPortalController(access as never, svc as never), access, svc };
}

describe('the portal routes', () => {
  it('read with disputes:read, scoped to the business and the mode (test by default)', async () => {
    const { ctl, access, svc } = portal();
    await ctl.list(user, 'm1', 'live', 'open', 'true', '10', 'c');
    expect(svc.list).toHaveBeenCalledWith('m1', 'live', { state: 'open', active: 'true', limit: '10', cursor: 'c' });
    await ctl.summary(user, 'm1', undefined);
    expect(svc.summary).toHaveBeenCalledWith('m1', 'test');
    await ctl.get(user, 'm1', 'd1', 'live');
    expect(svc.getForMerchant).toHaveBeenCalledWith('m1', 'live', 'd1');
    const set = vi.fn();
    await ctl.file(user, 'm1', 'd1', 'i1', { set }, 'live');
    expect(svc.rowFor).toHaveBeenCalledWith({ merchantId: 'm1', mode: 'live' }, 'd1');
    expect(svc.file).toHaveBeenCalledWith(dispute, 'i1');
    // Evidence is always a download, never rendered in this origin.
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ 'content-disposition': 'attachment; filename="proof.pdf"', 'x-content-type-options': 'nosniff' }),
    );
    for (const call of access.require.mock.calls) expect(call).toEqual(['m1', 'u1', 'disputes:read']);
    expect(access.require).toHaveBeenCalledTimes(4);
  });

  it('respond with disputes:respond, as the merchant party, on the business’s own dispute', async () => {
    const { ctl, access, svc } = portal();
    await ctl.message(user, 'm1', 'd1', { message: 'Delivered.' }, 'live');
    expect(svc.addMessage).toHaveBeenCalledWith(dispute, { party: 'merchant', id: 'u1' }, 'Delivered.');
    const upload = { originalname: 'p.pdf', mimetype: 'application/pdf', size: 8, buffer: Buffer.from('%PDF-1.4') };
    await ctl.upload(user, 'm1', 'd1', upload, { description: 'Receipt' }, 'live');
    expect(svc.addFile).toHaveBeenCalledWith(dispute, { party: 'merchant', id: 'u1' }, upload, 'Receipt');
    await ctl.submit(user, 'm1', 'd1', 'live');
    expect(svc.submit).toHaveBeenCalledWith(dispute, 'u1');
    await ctl.accept(user, 'm1', 'd1', 'live');
    expect(svc.accept).toHaveBeenCalledWith(dispute, 'u1');
    for (const call of access.require.mock.calls) expect(call).toEqual(['m1', 'u1', 'disputes:respond']);
    for (const call of svc.rowFor.mock.calls) expect(call).toEqual([{ merchantId: 'm1', mode: 'live' }, 'd1']);
    expect(svc.forMerchant).toHaveBeenCalledTimes(4);
  });

  it('simulates and decides test disputes for whoever manages the sandbox — test mode only', async () => {
    const { ctl, access, svc } = portal();
    await ctl.openTest(user, 'm1', { paymentId: 'p1', reasonCode: 'other', reason: 'Trying it' }, 'test');
    expect(svc.openTest).toHaveBeenCalledWith(merchant, 'test', 'u1', { paymentId: 'p1', reasonCode: 'other', reason: 'Trying it' });
    await ctl.testDecide(user, 'm1', 'd1', { outcome: 'lost' }, 'live');
    // Pinned to test whatever the query says: a live dispute is the reviewer's.
    expect(svc.rowFor).toHaveBeenCalledWith({ merchantId: 'm1', mode: 'test' }, 'd1');
    expect(svc.decide).toHaveBeenCalledWith(dispute, 'lost', 'u1', undefined);
    for (const call of access.require.mock.calls) expect(call).toEqual(['m1', 'u1', 'developers:manage']);
  });

  it('refuses anyone not signed in', async () => {
    const { ctl } = portal();
    await expect(ctl.list(undefined, 'm1')).rejects.toThrow();
  });
});

describe('the customer routes', () => {
  it('scope every dispute to the signed-in customer and act as the customer party', async () => {
    const svc = service();
    const ctl = new CustomerDisputesController(svc as never);
    await ctl.myPayments(user, '5', undefined);
    expect(svc.myPayments).toHaveBeenCalledWith('u1', { limit: '5', cursor: undefined });
    await ctl.myPayment(user, 'p1');
    expect(svc.myPayment).toHaveBeenCalledWith('u1', 'p1');
    await ctl.open(user, 'p1', { reasonCode: 'not_received', reason: 'Never came', amount: '40.00' });
    expect(svc.openByCustomer).toHaveBeenCalledWith('u1', 'p1', { reasonCode: 'not_received', reason: 'Never came', amount: '40.00' });
    await ctl.mine(user, undefined, undefined);
    expect(svc.mine).toHaveBeenCalledWith('u1', { limit: undefined, cursor: undefined });
    await ctl.get(user, 'd1');
    await ctl.message(user, 'd1', { message: 'Still waiting.' });
    expect(svc.addMessage).toHaveBeenCalledWith(dispute, { party: 'customer', id: 'u1' }, 'Still waiting.');
    await ctl.withdraw(user, 'd1');
    expect(svc.withdraw).toHaveBeenCalledWith(dispute, 'u1');
    await ctl.file(user, 'd1', 'i1', { set: vi.fn() });
    for (const call of svc.rowFor.mock.calls) expect(call).toEqual([{ customerUserId: 'u1' }, 'd1']);
    expect(svc.forMerchant).not.toHaveBeenCalled();
    await expect(ctl.mine(undefined, undefined, undefined)).rejects.toThrow();
  });
});

describe('the reviewer routes', () => {
  it('decide as the platform, recorded against the reviewer', async () => {
    const svc = service();
    const ctl = new AdminDisputesController(svc as never);
    await ctl.queue(user, undefined, '20', undefined);
    expect(svc.adminQueue).toHaveBeenCalledWith({ state: undefined, limit: '20', cursor: undefined });
    await ctl.decide(user, 'd1', { outcome: 'won', note: 'Proven' });
    expect(svc.decide).toHaveBeenCalledWith(dispute, 'won', 'u1', 'Proven');
    await ctl.message(user, 'd1', { message: 'Please send the tracking number.' });
    expect(svc.addMessage).toHaveBeenCalledWith(dispute, { party: 'platform', id: 'u1' }, 'Please send the tracking number.');
    expect(svc.forPlatform).toHaveBeenCalledTimes(2);
    // Every route asks whether the caller may review — first at all, then this dispute.
    expect(svc.assertReviewer.mock.calls).toEqual([
      ['u1', null],
      ['u1', null],
      ['u1', dispute],
      ['u1', null],
      ['u1', dispute],
    ]);
    await expect(ctl.queue(undefined)).rejects.toThrow();
  });

  it('stops before reading the dispute when the caller is not a reviewer', async () => {
    const svc = service();
    svc.assertReviewer.mockRejectedValueOnce(new Error('Only a FinFusion dispute reviewer can do this.'));
    const ctl = new AdminDisputesController(svc as never);
    await expect(ctl.decide(user, 'd1', { outcome: 'lost' })).rejects.toThrow(/reviewer/);
    expect(svc.rowFor).not.toHaveBeenCalled();
    expect(svc.decide).not.toHaveBeenCalled();
  });
});

describe('the internal chargeback sink', () => {
  it('takes the relay’s envelope with the internal key, and nothing without it', async () => {
    const svc = service();
    const ctl = new DisputesInternalController(svc as never);
    const env = { type: 'card.chargeback.opened' } as never;
    await expect(ctl.chargeback(undefined, env)).rejects.toThrow(/internal key/);
    await expect(ctl.chargeback('wrong', env)).rejects.toThrow(/internal key/);
    expect(svc.intakeChargeback).not.toHaveBeenCalled();
    await ctl.chargeback(process.env.INTERNAL_API_KEY ?? 'dev-internal-key', env);
    expect(svc.intakeChargeback).toHaveBeenCalledWith(env);
  });
});

describe('the server API', () => {
  it('reads disputes in the key’s own mode', async () => {
    const svc = service();
    const ctl = new DisputesApiController(svc as never);
    const key = { merchant, mode: 'live', apiKeyId: 'k1' } as never;
    await ctl.list(key, 'review', undefined, '20', undefined);
    expect(svc.list).toHaveBeenCalledWith('m1', 'live', { state: 'review', active: undefined, limit: '20', cursor: undefined });
    await ctl.get(key, 'd1');
    expect(svc.getForMerchant).toHaveBeenCalledWith('m1', 'live', 'd1');
  });
});
