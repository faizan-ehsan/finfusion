import { describe, expect, it, vi } from 'vitest';
import { PopupBlockedError, openCheckout, type Host, type MessageLike, type PopupLike } from '../checkout.js';
import { checkoutMessage } from '../protocol.js';

const SESSION = '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d';
const PAYMENT = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const cfg = { checkoutUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3000/api/v1' };

class FakePopup implements PopupLike {
  closed = false;
  location = { href: 'about:blank' };
  close = vi.fn(() => {
    this.closed = true;
  });
  focus = vi.fn();
}

/** A page at http://localhost:4400, with a timer the test ticks by hand and a fetch the test answers. */
function fakeHost(opts: { blocked?: boolean; session?: unknown; fetchFails?: boolean } = {}) {
  const listeners = new Set<(e: MessageLike) => void>();
  const ticks: Array<() => void> = [];
  const popup = new FakePopup();
  const host: Host & { popup: FakePopup; opened: string[]; assigned: string[]; send(e: MessageLike): void; tick(): Promise<void> } = {
    popup,
    opened: [],
    assigned: [],
    location: {
      origin: 'http://localhost:4400',
      assign(url: string) {
        host.assigned.push(url);
      },
    },
    open(url: string) {
      host.opened.push(url);
      return opts.blocked ? null : popup;
    },
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
    setInterval: (fn) => {
      ticks.push(fn);
      return ticks.length;
    },
    clearInterval: (idx) => {
      ticks[(idx as number) - 1] = () => undefined;
    },
    fetch: vi.fn(async () => {
      if (opts.fetchFails) throw new Error('offline');
      return new Response(JSON.stringify(opts.session ?? { id: SESSION, status: 'open', attempt: null }), { status: 200 });
    }),
    send(e) {
      for (const fn of [...listeners]) fn(e);
    },
    async tick() {
      for (const fn of [...ticks]) fn();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    },
  };
  return { host, listeners };
}

const from = (popup: unknown, data: unknown, origin = 'http://localhost:3000'): MessageLike => ({ origin, source: popup, data });

describe('a checkout in a popup', () => {
  it('opens the session’s checkout, centred, told who opened it — and resolves on the completed message', async () => {
    const { host, listeners } = fakeHost();
    const onReady = vi.fn();
    const onComplete = vi.fn();
    const p = openCheckout(host, cfg, { sessionId: SESSION, onReady, onComplete });
    const url = new URL(host.opened[0]!);
    expect(url.pathname).toBe(`/checkout/${SESSION}`);
    expect(url.searchParams.get('ff_origin')).toBe('http://localhost:4400');

    host.send(from(host.popup, checkoutMessage('ready', SESSION, 'open', null)));
    expect(onReady).toHaveBeenCalledWith(SESSION);
    host.send(from(host.popup, checkoutMessage('completed', SESSION, 'completed', PAYMENT)));
    await expect(p).resolves.toEqual({ status: 'completed', sessionId: SESSION, paymentId: PAYMENT });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(host.popup.close).toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('ignores a message from another origin, another window, or about another session', async () => {
    const { host } = fakeHost();
    const p = openCheckout(host, cfg, { sessionId: SESSION });
    host.send(from(host.popup, checkoutMessage('completed', SESSION, 'completed', PAYMENT), 'https://evil.example'));
    host.send(from({}, checkoutMessage('completed', SESSION, 'completed', PAYMENT)));
    host.send(from(host.popup, checkoutMessage('completed', PAYMENT, 'completed', PAYMENT)));
    host.send(from(host.popup, { type: 'completed' }));
    let settled = false;
    void p.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    host.send(from(host.popup, checkoutMessage('canceled', SESSION, 'open', null)));
    await expect(p).resolves.toMatchObject({ status: 'canceled' });
  });

  it('when the window is closed without a word, asks the API how the session ended', async () => {
    const paid = fakeHost({ session: { id: SESSION, status: 'completed', attempt: { id: PAYMENT, status: 'succeeded' } } });
    const onComplete = vi.fn();
    const p1 = openCheckout(paid.host, cfg, { sessionId: SESSION, onComplete });
    paid.host.popup.closed = true;
    await paid.host.tick();
    await expect(p1).resolves.toEqual({ status: 'completed', sessionId: SESSION, paymentId: PAYMENT });
    expect(onComplete).toHaveBeenCalled();
    expect(paid.host.fetch).toHaveBeenCalledWith(`http://localhost:3000/api/v1/checkout/sessions/${SESSION}`, expect.anything());

    const abandoned = fakeHost();
    const onClose = vi.fn();
    const p2 = openCheckout(abandoned.host, cfg, { sessionId: SESSION, onClose });
    abandoned.host.popup.closed = true;
    await abandoned.host.tick();
    await expect(p2).resolves.toMatchObject({ status: 'closed' });
    expect(onClose).toHaveBeenCalled();

    const offline = fakeHost({ fetchFails: true });
    const p3 = openCheckout(offline.host, cfg, { sessionId: SESSION });
    offline.host.popup.closed = true;
    await offline.host.tick();
    await expect(p3).resolves.toMatchObject({ status: 'closed' });
  });

  it('reports a closed window as closed when the API cannot say otherwise', async () => {
    const { host } = fakeHost();
    host.fetch = vi.fn(async () => new Response('{}', { status: 500 }));
    const p = openCheckout(host, cfg, { sessionId: SESSION });
    host.popup.closed = true;
    await host.tick();
    await expect(p).resolves.toMatchObject({ status: 'closed' });
  });

  it('closes a reserved window that can no longer be pointed anywhere, and takes the tab to the checkout instead', async () => {
    const { host } = fakeHost();
    const dead = new FakePopup();
    Object.defineProperty(dead, 'location', {
      get: () => ({
        set href(_v: string) {
          throw new Error('cross-origin');
        },
      }),
    });
    await expect(openCheckout(host, cfg, { sessionId: SESSION }, dead)).resolves.toMatchObject({ status: 'redirected' });
    expect(dead.close).toHaveBeenCalled();
    expect(host.opened).toEqual([]);
    expect(host.assigned).toEqual([`http://localhost:3000/checkout/${SESSION}`]);
  });

  it('resolves completed without a payment id when the checkout did not send one', async () => {
    const { host } = fakeHost();
    const p = openCheckout(host, cfg, { sessionId: SESSION });
    host.send(from(host.popup, checkoutMessage('completed', SESSION, 'completed', null)));
    await expect(p).resolves.toEqual({ status: 'completed', sessionId: SESSION, paymentId: null });
  });

  it('points a window reserved during the click at the checkout, rather than opening another', async () => {
    const { host } = fakeHost();
    const reserved = new FakePopup();
    const p = openCheckout(host, cfg, { sessionId: SESSION }, reserved);
    expect(host.opened).toEqual([]);
    expect(reserved.location.href).toContain(`/checkout/${SESSION}?ff_sdk=1`);
    host.send(from(reserved, checkoutMessage('expired', SESSION, 'expired', null)));
    await expect(p).resolves.toMatchObject({ status: 'expired' });
  });
});

describe('when there is no popup', () => {
  it('falls back to sending the whole tab to the checkout', async () => {
    const { host } = fakeHost({ blocked: true });
    await expect(openCheckout(host, cfg, { sessionId: SESSION })).resolves.toMatchObject({ status: 'redirected' });
    expect(host.assigned).toEqual([`http://localhost:3000/checkout/${SESSION}`]);
  });

  it('or refuses, when the page asked not to be navigated', async () => {
    const { host } = fakeHost({ blocked: true });
    await expect(openCheckout(host, cfg, { sessionId: SESSION, fallback: 'none' })).rejects.toBeInstanceOf(PopupBlockedError);
    expect(host.assigned).toEqual([]);
  });

  it('redirects when asked to', async () => {
    const { host } = fakeHost();
    await expect(openCheckout(host, cfg, { sessionId: SESSION, mode: 'redirect' })).resolves.toMatchObject({ status: 'redirected' });
    expect(host.opened).toEqual([]);
  });

  it('refuses a session id that is not one, and closes any window it reserved', async () => {
    const { host } = fakeHost();
    const reserved = new FakePopup();
    await expect(openCheckout(host, cfg, { sessionId: '../../admin' }, reserved)).rejects.toThrow(/session id/);
    expect(reserved.close).toHaveBeenCalled();
  });
});
