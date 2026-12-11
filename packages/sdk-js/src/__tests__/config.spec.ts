import { describe, expect, it, vi } from 'vitest';
import type { Host, MessageLike, PopupLike } from '../checkout.js';
import { checkoutWith, FinFusion, resolveConfig, setDefaultCheckoutUrl, VERSION } from '../index.js';
import { checkoutMessage } from '../protocol.js';

describe('where the SDK talks to', () => {
  it('defaults to the origin the script came from, and its /api/v1', () => {
    expect(resolveConfig({}, 'http://localhost:3000')).toEqual({ checkoutUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3000/api/v1' });
    expect(resolveConfig({}, 'https://pay.finfusion.example/')).toEqual({
      checkoutUrl: 'https://pay.finfusion.example',
      apiUrl: 'https://pay.finfusion.example/api/v1',
    });
  });

  it('takes what it is given over the default', () => {
    expect(resolveConfig({ checkoutUrl: 'https://pay.example', apiUrl: 'https://api.example/api/v1/' }, 'http://localhost:3000')).toEqual({
      checkoutUrl: 'https://pay.example',
      apiUrl: 'https://api.example/api/v1',
    });
  });

  it('refuses to run without knowing FinFusion’s origin, or with one it would not trust', () => {
    setDefaultCheckoutUrl(undefined);
    expect(() => resolveConfig({}, undefined)).toThrow(/checkoutUrl/);
    expect(() => resolveConfig({ checkoutUrl: 'http://pay.example' }, undefined)).toThrow(/checkoutUrl/);
    expect(() => resolveConfig({ checkoutUrl: 'https://pay.example/path' }, undefined)).toThrow(/checkoutUrl/);
    expect(() => resolveConfig({ checkoutUrl: 'https://pay.example', apiUrl: 'javascript:alert(1)' }, undefined)).toThrow(/apiUrl/);
  });

  it('knows its own version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('FinFusion()', () => {
  it('builds an instance on the page’s window, pointed where it was told', async () => {
    const opened: string[] = [];
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:4400', assign: (u: string) => opened.push(`assign:${u}`) },
      open: (u: string) => {
        opened.push(u);
        return null;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined,
      fetch: async () => new Response('{}'),
    });
    try {
      setDefaultCheckoutUrl('http://localhost:3000');
      const ff = FinFusion();
      expect(ff.version).toBe(VERSION);
      expect(ff.config).toEqual({ checkoutUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3000/api/v1' });
      // A blocked popup falls back to taking the tab to the checkout.
      await expect(ff.checkout({ sessionId: '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d' })).resolves.toMatchObject({ status: 'redirected' });
      expect(opened.at(-1)).toBe('assign:http://localhost:3000/checkout/6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d');
      expect(() => ff.button({ buttonId: 'not-an-id', container: {} as Element })).toThrow(/buttonId/);
    } finally {
      vi.unstubAllGlobals();
      setDefaultCheckoutUrl(undefined);
    }
  });
});

describe('a checkout whose session the merchant’s server creates on click', () => {
  const SESSION = '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d';
  const cfg = { checkoutUrl: 'http://localhost:3000', apiUrl: 'http://localhost:3000/api/v1' };

  function page(opts: { blocked?: boolean } = {}) {
    const listeners = new Set<(e: MessageLike) => void>();
    const state = { closed: false };
    const close = vi.fn(() => {
      state.closed = true;
    });
    const popup: PopupLike = {
      get closed() {
        return state.closed;
      },
      location: { href: 'about:blank' },
      close,
    };
    const opened: string[] = [];
    const assign = vi.fn();
    const host: Host = {
      location: { origin: 'http://localhost:4400', assign },
      open: (url) => {
        opened.push(url);
        return opts.blocked ? null : popup;
      },
      addEventListener: (_t, fn) => listeners.add(fn),
      removeEventListener: (_t, fn) => listeners.delete(fn),
      setInterval: () => 1,
      clearInterval: () => undefined,
      fetch: vi.fn(),
    };
    const send = (data: unknown) => {
      for (const fn of [...listeners]) fn({ origin: 'http://localhost:3000', source: popup, data });
    };
    return { host, popup, opened, send, assign, close };
  }

  it('reserves the window inside the click — before the server answers — then points it at the session', async () => {
    const { host, popup, opened, send } = page();
    let answer: (id: string) => void = () => undefined;
    const p = checkoutWith(host, cfg, { createSession: () => new Promise<string>((r) => (answer = r)) });
    // Synchronously, in the same tick as the click: a blank window, not yet anywhere.
    expect(opened).toEqual(['about:blank']);
    // While the merchant's server is still working, it waits.
    await new Promise((r) => setTimeout(r, 0));
    expect(popup.location.href).toBe('about:blank');
    answer(SESSION);
    await new Promise((r) => setTimeout(r, 0));
    expect(popup.location.href).toBe(`http://localhost:3000/checkout/${SESSION}?ff_sdk=1&ff_origin=http%3A%2F%2Flocalhost%3A4400`);
    send(checkoutMessage('completed', SESSION, 'completed', null));
    await expect(p).resolves.toEqual({ status: 'completed', sessionId: SESSION, paymentId: null });
  });

  it('closes the reserved window when the server fails, and hands the caller the error', async () => {
    const { host, close } = page();
    await expect(checkoutWith(host, cfg, { createSession: () => Promise.reject(new Error('out of stock')) })).rejects.toThrow('out of stock');
    expect(close).toHaveBeenCalled();
  });

  it('closes it too when the server answers something that is not a session id', async () => {
    const { host, close } = page();
    await expect(checkoutWith(host, cfg, { createSession: () => Promise.resolve('../admin') })).rejects.toThrow(/session id/);
    expect(close).toHaveBeenCalled();
  });

  it('reserves nothing for a redirect, and refuses to be given both a session and a way to make one', async () => {
    const { host, opened, assign } = page();
    await expect(checkoutWith(host, cfg, { mode: 'redirect', createSession: () => Promise.resolve(SESSION) })).resolves.toMatchObject({ status: 'redirected' });
    expect(opened).toEqual([]);
    expect(assign).toHaveBeenCalledWith(`http://localhost:3000/checkout/${SESSION}`);
    await expect(checkoutWith(host, cfg, { sessionId: SESSION, createSession: () => Promise.resolve(SESSION) })).rejects.toThrow(/not both/);
  });

  it('when the reservation itself is blocked, tries again with the session and falls back to a redirect', async () => {
    const { host, opened } = page({ blocked: true });
    await expect(checkoutWith(host, cfg, { createSession: () => Promise.resolve(SESSION) })).resolves.toMatchObject({ status: 'redirected' });
    expect(opened).toEqual(['about:blank', expect.stringContaining(`/checkout/${SESSION}?ff_sdk=1`)]);
  });

  it('refuses a call with neither', async () => {
    const { host } = page();
    await expect(checkoutWith(host, cfg, {})).rejects.toThrow(/session id/);
  });
});
