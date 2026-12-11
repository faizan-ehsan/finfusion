import { describe, expect, it, vi } from 'vitest';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import {
  AUDITED,
  AuditInterceptor,
  Audited,
  LogAuditSink,
  type AuditEvent,
  type AuditSink,
} from '../audit/audit.interceptor.js';
import { TraceContext } from '../trace/trace-context.js';

/**
 * The audit hook (M00): annotated routes record who did what to which
 * resource, with the outcome and the trace id; everything else is untouched.
 */

function handlerWith(meta?: object) {
  const handler = () => undefined;
  if (meta) Reflect.defineMetadata(AUDITED, meta, handler);
  return handler;
}

function ctx(handler: () => void, req: object, type = 'http'): ExecutionContext {
  return {
    getType: () => type,
    getHandler: () => handler,
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function capture(): { sink: AuditSink; events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  return { events, sink: { record: (e) => void events.push(e) } };
}

const req = {
  method: 'POST',
  originalUrl: '/api/v1/cards/c-1/reveal',
  params: { id: 'c-1' },
  user: { sub: 'u-1', roles: ['user'] },
};

describe('AuditInterceptor', () => {
  it('records a successful annotated call with actor, resource and trace id', async () => {
    const { sink, events } = capture();
    const i = new AuditInterceptor(new Reflector(), 'cards', sink);
    const next: CallHandler = { handle: () => of({ ok: true }) };

    await TraceContext.run({ traceId: 'trace-42' }, () =>
      lastValueFrom(i.intercept(ctx(handlerWith({ action: 'card.reveal' }), req), next)),
    );
    await flush();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'card.reveal',
      service: 'cards',
      actorId: 'u-1',
      roles: ['user'],
      resourceId: 'c-1',
      method: 'POST',
      path: '/api/v1/cards/c-1/reveal',
      outcome: 'success',
      traceId: 'trace-42',
    });
    expect(Date.parse(events[0].at)).not.toBeNaN();
  });

  it('records a failure with the error code, and still rethrows it', async () => {
    const { sink, events } = capture();
    const i = new AuditInterceptor(new Reflector(), 'kyc', sink);
    const boom = Object.assign(new Error('nope'), { response: { error: { code: 'forbidden' } } });
    const next: CallHandler = { handle: () => throwError(() => boom) };

    await expect(
      lastValueFrom(i.intercept(ctx(handlerWith({ action: 'kyc.case.decided' }), req), next)),
    ).rejects.toBe(boom);
    await flush();

    expect(events[0]).toMatchObject({ action: 'kyc.case.decided', outcome: 'failure', errorCode: 'forbidden' });
  });

  it('reads the resource from a named route parameter', async () => {
    const { sink, events } = capture();
    const i = new AuditInterceptor(new Reflector(), 'merchant', sink);
    const next: CallHandler = { handle: () => of(null) };
    const r = { ...req, params: { keyId: 'k-9' }, user: undefined };

    await lastValueFrom(
      i.intercept(ctx(handlerWith({ action: 'apikey.revoked', resourceParam: 'keyId' }), r), next),
    );
    await flush();

    expect(events[0]).toMatchObject({ resourceId: 'k-9', actorId: null, roles: [] });
  });

  it('leaves unannotated and non-HTTP handlers alone', async () => {
    const { sink, events } = capture();
    const i = new AuditInterceptor(new Reflector(), 'x', sink);
    const next: CallHandler = { handle: () => of(1) };

    await lastValueFrom(i.intercept(ctx(handlerWith(), req), next));
    await lastValueFrom(i.intercept(ctx(handlerWith({ action: 'a' }), req, 'rpc'), next));
    await flush();

    expect(events).toHaveLength(0);
  });

  it('never fails the request when the sink throws', async () => {
    const sink: AuditSink = { record: () => Promise.reject(new Error('db down')) };
    const i = new AuditInterceptor(new Reflector(), 'x', sink);
    const next: CallHandler = { handle: () => of('done') };

    await expect(
      lastValueFrom(i.intercept(ctx(handlerWith({ action: 'a' }), req), next)),
    ).resolves.toBe('done');
    await flush();
  });

  it('falls back to a structured log line when no sink is given', async () => {
    const log = vi.spyOn(LogAuditSink.prototype, 'record');
    const i = new AuditInterceptor(new Reflector(), 'x');
    const next: CallHandler = { handle: () => of(1) };

    await lastValueFrom(i.intercept(ctx(handlerWith({ action: 'profile.updated' }), req), next));
    await flush();

    expect(log).toHaveBeenCalledWith(expect.objectContaining({ action: 'profile.updated' }));
    log.mockRestore();
  });

  it('the decorator stores the action and options as metadata', () => {
    class C {
      @Audited('card.freeze', { resourceParam: 'cardId' })
      freeze() {
        return 1;
      }
    }
    expect(Reflect.getMetadata(AUDITED, C.prototype.freeze)).toEqual({ action: 'card.freeze', resourceParam: 'cardId' });
  });
});
