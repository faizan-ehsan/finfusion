import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { InvoicesController, sendPdf } from '../invoices.controller.js';
import { InvoicesApiController } from '../invoices-api.controller.js';
import { InvoicePublicController } from '../invoice-public.controller.js';
import type { InvoicesService } from '../invoices.service.js';
import type { MerchantAccess } from '../../access/merchant-access.service.js';
import type { ApiIdempotencyService } from '../../acquiring/idempotency.service.js';
import type { ApiPrincipal } from '../../api-keys/api-keys.service.js';

const M = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const user = { sub: 'user-1' } as unknown as AuthUser;
const merchant = { id: M, displayName: 'Shop' };
const pdf = { body: Buffer.from('%PDF-1.4'), filename: 'INV-0001.pdf', etag: '"x"' };

function svc() {
  return {
    list: vi.fn(async () => ({ data: [], meta: {} })),
    summary: vi.fn(async () => ({ data: [] })),
    create: vi.fn(async () => ({})),
    get: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
    remove: vi.fn(async () => undefined),
    send: vi.fn(async () => ({})),
    remind: vi.fn(async () => ({})),
    void: vi.fn(async () => ({})),
    recordManualPayment: vi.fn(async () => ({})),
    removeManualPayment: vi.fn(async () => ({})),
    pdf: vi.fn(async () => pdf),
    listTemplates: vi.fn(async () => []),
    createTemplate: vi.fn(async () => ({})),
    getTemplate: vi.fn(async () => ({})),
    updateTemplate: vi.fn(async () => ({})),
    deleteTemplate: vi.fn(async () => undefined),
    publicView: vi.fn(async () => ({})),
    publicPdf: vi.fn(async () => pdf),
    openPayment: vi.fn(async () => ({ id: ID })),
  };
}

describe('InvoicesController (portal)', () => {
  it('asks for the permission each route needs — and an active business to create or send', async () => {
    const access = { require: vi.fn(async () => ({ merchant })), requireActive: vi.fn(async () => ({ merchant })) };
    const s = svc();
    const ctl = new InvoicesController(access as unknown as MerchantAccess, s as unknown as InvoicesService);
    const res = { set: vi.fn() };
    const calls: Array<[string, 'require' | 'requireActive', () => Promise<unknown>]> = [
      ['invoices:read', 'require', () => ctl.list(user, M)],
      ['invoices:read', 'require', () => ctl.summary(user, M)],
      ['invoices:write', 'requireActive', () => ctl.create(user, M, { items: [] })],
      ['invoices:read', 'require', () => ctl.get(user, M, ID)],
      ['invoices:write', 'require', () => ctl.update(user, M, ID, {})],
      ['invoices:write', 'require', () => ctl.remove(user, M, ID)],
      ['invoices:write', 'requireActive', () => ctl.send(user, M, ID)],
      ['invoices:write', 'requireActive', () => ctl.remind(user, M, ID)],
      ['invoices:write', 'require', () => ctl.void(user, M, ID, { reason: 'dup' })],
      ['invoices:write', 'require', () => ctl.recordPayment(user, M, ID, { amount: '1.00' })],
      ['invoices:write', 'require', () => ctl.removePayment(user, M, ID, ID)],
      ['invoices:read', 'require', () => ctl.pdf(user, M, ID, res)],
      ['invoices:read', 'require', () => ctl.templates(user, M)],
      ['invoices:write', 'require', () => ctl.createTemplate(user, M, { name: 'T' })],
      ['invoices:read', 'require', () => ctl.template(user, M, ID)],
      ['invoices:write', 'require', () => ctl.updateTemplate(user, M, ID, { name: 'T2' })],
      ['invoices:write', 'require', () => ctl.deleteTemplate(user, M, ID)],
    ];
    for (const [permission, kind, call] of calls) {
      access.require.mockClear();
      access.requireActive.mockClear();
      await call();
      expect(access[kind].mock.calls, permission).toEqual([[M, 'user-1', permission]]);
    }
    expect(s.void).toHaveBeenCalledWith(merchant, 'test', { kind: 'user', id: 'user-1' }, ID, 'dup');
    expect(s.list).toHaveBeenCalledWith(M, 'test', { status: undefined, customerId: undefined, search: undefined, limit: undefined, cursor: undefined });
  });

  it('serves a PDF inline, named, and never from a shared cache', () => {
    const res = { set: vi.fn() };
    const file = sendPdf(res, pdf);
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'content-type': 'application/pdf',
        'content-disposition': 'inline; filename="INV-0001.pdf"',
        'content-length': '8',
        etag: '"x"',
        'cache-control': 'private, no-cache',
      }),
    );
    expect(file).toBeDefined();
  });
});

describe('InvoicesApiController (server API)', () => {
  it('acts as the key, in its mode, and creates through idempotency', async () => {
    const s = svc();
    const idem = { run: vi.fn(async (_scope: unknown, _key: unknown, _body: unknown, fn: () => Promise<unknown>) => fn()) };
    const ctl = new InvoicesApiController(s as unknown as InvoicesService, idem as unknown as ApiIdempotencyService);
    const key = { merchant, mode: 'live', apiKeyId: 'k1' } as unknown as ApiPrincipal;
    await ctl.create(key, 'idem-1', { items: [] });
    expect(idem.run).toHaveBeenCalledWith({ merchantId: M, mode: 'live', route: 'invoices.create' }, 'idem-1', { items: [] }, expect.any(Function), { required: false });
    expect(s.create).toHaveBeenCalledWith(merchant, 'live', { kind: 'api_key', id: 'k1' }, { items: [] });
    await ctl.list(key, 'open');
    expect(s.list).toHaveBeenCalledWith(M, 'live', { status: 'open', customerId: undefined, limit: undefined, cursor: undefined });
    await ctl.get(key, ID);
    await ctl.send(key, ID);
    await ctl.remind(key, ID);
    await ctl.void(key, ID, {});
    await ctl.recordPayment(key, ID, { amount: '5.00' });
    await ctl.pdf(key, ID, { set: vi.fn() });
    for (const fn of [s.get, s.send, s.remind, s.void, s.recordManualPayment, s.pdf]) expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('InvoicePublicController (the customer)', () => {
  it('shows, renders and opens a payment for the token in the link', async () => {
    const s = svc();
    const ctl = new InvoicePublicController(s as unknown as InvoicesService);
    await ctl.view('tok');
    await ctl.pdf('tok', { set: vi.fn() });
    await ctl.pay('tok', { amount: '10.00' });
    expect(s.publicView).toHaveBeenCalledWith('tok');
    expect(s.publicPdf).toHaveBeenCalledWith('tok');
    expect(s.openPayment).toHaveBeenCalledWith('tok', { amount: '10.00' });
  });
});
