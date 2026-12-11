'use client';

import { api, ApiError } from './api';
import type { MessageKey } from './i18n';

/**
 * Password sign-in, including the second step when the account has two-step
 * sign-in on (Phase 0–7 audit).
 *
 * Until the audit the auth service never asked for the second factor at all —
 * a TOTP code was only checked for step-up — so `POST /auth/login` always
 * answered a token pair and every screen treated it as one. Now an account
 * with TOTP on answers `{ mfaRequired, mfaToken }` instead, and a screen that
 * stored that as a session would sign the user in with no tokens. The user
 * app, the operator console and the agent portal all sign in through here so
 * the two shapes are told apart in one place.
 */
export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface MfaChallenge {
  mfaRequired: true;
  mfaToken: string;
  expiresIn: number;
  methods: Array<'totp' | 'recovery_code'>;
}

export type SignInResult = { kind: 'session'; tokens: TokenPair } | { kind: 'mfa'; challenge: MfaChallenge };

/**
 * A stable id for this browser, sent with every sign-in. The auth service keys
 * "remember this device" and the known-devices list on it; without it a login
 * could never skip the second step, however often the box was ticked.
 */
export function deviceId(): string {
  if (typeof window === 'undefined') return 'server';
  try {
    let id = localStorage.getItem('ff_device');
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem('ff_device', id);
    }
    return id;
  } catch {
    return 'no-storage';
  }
}

/** `+923001234567` is a phone; anything with an `@` is an email. */
export function identifierBody(raw: string): { email: string } | { phone: string } {
  const value = raw.trim();
  if (/^\+?[0-9][0-9 ()-]{6,}$/.test(value) && !value.includes('@')) {
    const digits = value.replace(/[^0-9]/g, '');
    return { phone: `+${digits}` };
  }
  return { email: value.toLowerCase() };
}

/** 0–4, one point each for length, mixed case, a digit and a symbol. */
export function passwordScore(pw: string): number {
  let s = 0;
  if (pw.length >= 10) s++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  return s;
}

export async function signIn(identifier: string, password: string): Promise<SignInResult> {
  const res = await api.post<TokenPair | MfaChallenge>(
    '/auth/login',
    { ...identifierBody(identifier), password, deviceFingerprint: deviceId() },
    false,
  );
  if ('mfaRequired' in res && res.mfaRequired) return { kind: 'mfa', challenge: res };
  return { kind: 'session', tokens: res as TokenPair };
}

export function completeMfa(input: {
  mfaToken: string;
  code?: string;
  recoveryCode?: string;
  rememberDevice: boolean;
}): Promise<TokenPair> {
  return api.post<TokenPair>('/auth/login/mfa', input, false);
}

/**
 * What to tell a person whose sign-in was refused, in their language.
 *
 * The service's own messages are English, and the cases a sign-in screen meets
 * are few enough to name: wrong credentials (401), locked (403), throttled
 * (429). Anything else gets the generic line rather than raw server text.
 */
export function signInErrorKey(err: unknown): MessageKey {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'a.login.invalid';
    if (err.status === 403) return 'a.login.locked';
    if (err.status === 429) return 'a.login.rateLimited';
  }
  return 'a.login.failed';
}

/** The second step's refusals: a wrong code, or a challenge that has run out. */
export function mfaErrorKey(err: unknown): MessageKey {
  if (err instanceof ApiError) {
    if (err.status === 401 && /expired|again/i.test(err.message)) return 'a.mfa.expired';
    if (err.status === 401 || err.status === 400) return 'a.mfa.wrong';
    if (err.status === 403) return 'a.login.locked';
    if (err.status === 429) return 'a.login.rateLimited';
  }
  return 'a.login.failed';
}
