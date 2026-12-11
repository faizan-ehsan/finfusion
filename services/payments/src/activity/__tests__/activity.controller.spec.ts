import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '@finfusion/platform';
import { ErrorCode } from '@finfusion/dto';
import { ActivityController, ReceiptsInternalController } from '../activity.controller.js';
import type { ActivityService } from '../activity.service.js';
import type { ReceiptsService } from '../../receipts/receipts.service.js';

/**
 * The activity controller, which is mostly about *headers*.
 *
 * That is why it needed covering and why the service tests could not do it.
 * `exportCsv` returning `truncated: true` is only useful if something puts it
 * on the wire — a caller who receives 5,000 rows of a 12,000-row history and no
 * indication of it has been handed a wrong answer that looks like a right one.
 * The service knows; the controller is what tells anybody.
 *
 * The receipt endpoint is the other half: three outcomes that are all
 * legitimate (ready / still being made / failed for good), which must be three
 * different status codes or a client cannot tell "wait" from "stop asking".
 */

function res() {
  const headers: Record<string, string> = {};
  let status = 200;
  return {
    spy: {
      set: vi.fn((h: Record<string, string>) => Object.assign(headers, h)),
      status: vi.fn((c: number) => (status = c)),
    },
    headers,
    get status() {
      return status;
    },
  };
}

function setup(over: Partial<Record<string, unknown>> = {}) {
  const activity = {
    list: vi.fn(async () => ({ data: [], meta: {} })),
    one: vi.fn(async () => ({ id: 'a-1', kind: 'payment' })),
    exportCsv: vi.fn(async () => ({ csv: 'a,b\r\n', rows: 5000, truncated: true })),
    exportPdf: vi.fn(async () => ({ pdf: Buffer.from('%PDF-'), rows: 12, truncated: false })),
    ...over,
  } as unknown as ActivityService;
  const receipts = {
    fetch: vi.fn(async () => ({ status: 'pending' as const })),
    generateDue: vi.fn(async () => ({ generated: 2, failed: 0 })),
  } as unknown as ReceiptsService;
  return {
    activity,
    receipts,
    controller: new ActivityController(activity, receipts),
    internal: new ReceiptsInternalController(receipts),
  };
}

const user = (over: Partial<AuthUser> = {}): AuthUser => ({ sub: 'u1', tier: 'tier2', ...over });

describe('the feed is scoped to the caller', () => {
  it('lists for the token subject and passes the cursor through', async () => {
    const { controller, activity } = setup();
    await controller.list(user({ sub: 'owner' }), '10', 'cur-1');
    expect(vi.mocked(activity.list).mock.calls[0][0]).toBe('owner');
    expect(vi.mocked(activity.list).mock.calls[0][2]).toBe('cur-1');
  });

  it('reads one item as the caller', async () => {
    const { controller, activity } = setup();
    await controller.one(user({ sub: 'owner' }), 'a-1');
    expect(vi.mocked(activity.one)).toHaveBeenCalledWith('owner', 'a-1');
  });
});

describe('exports say when they are incomplete', () => {
  it('puts the row count and truncation flag on the CSV response', async () => {
    // The assertion that earns this file. A silently truncated export is a
    // wrong answer wearing the costume of a right one.
    const { controller } = setup();
    const r = res();
    await controller.export(user(), r.spy, '5000');
    expect(r.headers['x-export-rows']).toBe('5000');
    expect(r.headers['x-export-truncated']).toBe('true');
  });

  it('reports an untruncated statement honestly too', async () => {
    const { controller } = setup();
    const r = res();
    await controller.statement(user(), r.spy, undefined);
    expect(r.headers['x-export-truncated']).toBe('false');
    expect(r.headers['x-export-rows']).toBe('12');
  });

  it('sends a CSV as an attachment, not as something a browser will render', async () => {
    const { controller } = setup();
    const r = res();
    await controller.export(user(), r.spy, undefined);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('never caches an export — it is one person’s financial history', async () => {
    const { controller } = setup();
    for (const call of ['export', 'statement'] as const) {
      const r = res();
      await controller[call](user(), r.spy, undefined);
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });

  it('leaves the row limit to the service when none is given', async () => {
    const { controller, activity } = setup();
    await controller.export(user(), res().spy, undefined);
    expect(vi.mocked(activity.exportCsv).mock.calls[0][1]).toBeUndefined();
  });
});

describe('a receipt has three honest outcomes', () => {
  it('answers 202 while it is still being made', async () => {
    // Not 404. A 404 tells a polling client to give up on a receipt that is
    // simply not finished yet.
    const { controller } = setup();
    const r = res();
    const body = await controller.receipt(user(), 'a-1', r.spy);
    expect(r.status).toBe(202);
    expect(body).toMatchObject({ status: 'pending' });
  });

  it('answers 409 when generation failed for good', async () => {
    // A client that keeps polling a permanently failed receipt polls forever.
    const { controller, receipts } = setup();
    vi.mocked(receipts.fetch).mockResolvedValueOnce({
      status: 'failed',
      failureReason: 'no template',
    } as never);
    await expect(controller.receipt(user(), 'a-1', res().spy as never)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
  });

  it('streams the PDF with its digest when it is ready', async () => {
    const { controller, receipts } = setup();
    vi.mocked(receipts.fetch).mockResolvedValueOnce({
      body: Buffer.from('%PDF-'),
      filename: 'receipt.pdf',
      bytes: 5,
      sha256: 'abc123',
    });
    const r = res();
    await controller.receipt(user(), 'a-1', r.spy);
    expect(r.headers['content-type']).toBe('application/pdf');
    // The digest travels with the file so a client can verify the bytes it got
    // are the bytes that were signed off.
    expect(r.headers['x-receipt-sha256']).toBe('abc123');
    // A settled movement's receipt never changes, so it caches hard — and
    // `private`, because it is one person's financial record.
    expect(r.headers['cache-control']).toMatch(/private/);
  });
});

describe('the internal receipt trigger is actually internal', () => {
  const KEY = 'dev-internal-key';
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY = KEY;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = saved;
  });

  it('refuses a caller with no key or a wrong one', async () => {
    const { internal } = setup();
    await expect(internal.run(undefined)).rejects.toThrow(/internal key/i);
    await expect(internal.run('nope')).rejects.toThrow(/internal key/i);
  });

  it('runs with the key', async () => {
    const { internal, receipts } = setup();
    await expect(internal.run(KEY)).resolves.toMatchObject({ generated: 2 });
    expect(vi.mocked(receipts.generateDue)).toHaveBeenCalled();
  });
});
