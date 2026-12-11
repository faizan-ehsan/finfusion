import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Request-scoped context carried across async boundaries so that traceId,
 * user, and idempotency key are available anywhere (logs, outgoing calls,
 * exception filter) without threading them through every function.
 */
export interface RequestContext {
  traceId: string;
  userId?: string;
  idempotencyKey?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const TraceContext = {
  run<T>(ctx: RequestContext, fn: () => T): T {
    return storage.run(ctx, fn);
  },
  get(): RequestContext | undefined {
    return storage.getStore();
  },
  traceId(): string {
    return storage.getStore()?.traceId ?? 'no-trace';
  },
  set(patch: Partial<RequestContext>): void {
    const current = storage.getStore();
    if (current) Object.assign(current, patch);
  },
};
