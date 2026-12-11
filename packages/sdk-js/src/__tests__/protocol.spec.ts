import { describe, expect, it } from 'vitest';
import {
  MESSAGE_SOURCE,
  checkoutMessage,
  isCheckoutMessage,
  isSessionId,
  normalizeOrigin,
  popupUrl,
  readSdkParams,
} from '../protocol.js';

const SESSION = '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d';
const PAYMENT = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';

describe('origins the checkout will post a result to', () => {
  it.each([
    ['https://shop.example', 'https://shop.example'],
    ['https://shop.example/', 'https://shop.example'],
    ['https://shop.example:8443', 'https://shop.example:8443'],
    ['http://localhost:4400', 'http://localhost:4400'],
    ['http://127.0.0.1:4400', 'http://127.0.0.1:4400'],
    ['http://[::1]:4400', 'http://[::1]:4400'],
  ])('accepts %s', (raw, origin) => {
    expect(normalizeOrigin(raw)).toBe(origin);
  });

  it.each([
    ['plain http off this machine', 'http://shop.example'],
    ['a path', 'https://shop.example/checkout'],
    ['a query', 'https://shop.example/?x=1'],
    ['a fragment', 'https://shop.example/#x'],
    ['credentials', 'https://user:pass@shop.example'],
    ['another scheme', 'javascript:alert(1)'],
    ['a file', 'file:///etc/passwd'],
    ['nothing', ''],
    ['not a string', 42],
    ['a host that differs once parsed', 'https://SHOP.example'],
  ])('refuses %s', (_why, raw) => {
    expect(normalizeOrigin(raw)).toBeNull();
  });
});

describe('the URL the SDK opens', () => {
  it('is the session’s checkout, told which origin to report to', () => {
    const url = new URL(popupUrl('http://localhost:3000', SESSION, 'http://localhost:4400'));
    expect(url.origin).toBe('http://localhost:3000');
    expect(url.pathname).toBe(`/checkout/${SESSION}`);
    expect(url.searchParams.get('ff_sdk')).toBe('1');
    expect(url.searchParams.get('ff_origin')).toBe('http://localhost:4400');
  });

  it('refuses a session id that could be a path, and an opener that could not safely hear the answer', () => {
    expect(() => popupUrl('http://localhost:3000', '../admin', 'http://localhost:4400')).toThrow(/session id/);
    expect(() => popupUrl('http://localhost:3000', SESSION, 'http://shop.example')).toThrow(/cannot receive/);
  });

  it('round-trips through what the checkout page reads', () => {
    const url = new URL(popupUrl('http://localhost:3000', SESSION, 'https://shop.example'));
    expect(readSdkParams(url.search)).toEqual({ origin: 'https://shop.example' });
    expect(readSdkParams('')).toBeNull();
    expect(readSdkParams('?ff_sdk=1&ff_origin=http://evil.example')).toBeNull();
    expect(readSdkParams('?ff_origin=https://shop.example')).toBeNull();
  });
});

describe('messages', () => {
  it('builds and recognises the protocol’s own', () => {
    const m = checkoutMessage('completed', SESSION, 'completed', PAYMENT);
    expect(m).toEqual({ source: MESSAGE_SOURCE, version: 1, type: 'completed', sessionId: SESSION, status: 'completed', paymentId: PAYMENT });
    expect(isCheckoutMessage(m)).toBe(true);
    expect(isCheckoutMessage(checkoutMessage('ready', SESSION, 'open', null))).toBe(true);
  });

  it.each([
    ['another source', { ...checkoutMessage('completed', SESSION, 'completed', null), source: 'x' }],
    ['another version', { ...checkoutMessage('completed', SESSION, 'completed', null), version: 2 }],
    ['an unknown type', { ...checkoutMessage('completed', SESSION, 'completed', null), type: 'paid' }],
    ['a session that is not an id', { ...checkoutMessage('completed', SESSION, 'completed', null), sessionId: 'x' }],
    ['a payment that is not an id', { ...checkoutMessage('completed', SESSION, 'completed', null), paymentId: 'x' }],
    ['a string', 'completed'],
    ['null', null],
  ])('ignores %s', (_why, data) => {
    expect(isCheckoutMessage(data)).toBe(false);
  });

  it('knows a session id when it sees one', () => {
    expect(isSessionId(SESSION)).toBe(true);
    expect(isSessionId(`${SESSION}/x`)).toBe(false);
  });
});
