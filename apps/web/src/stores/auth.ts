'use client';

import { create } from 'zustand';
import {
  api,
  setAccessToken,
  setRefreshToken,
  getRefreshToken,
  getAccessToken,
  setOnSessionExpired,
} from '@/lib/api';

interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

interface AuthState {
  authenticated: boolean;
  userId: string | null;
  hydrated: boolean;
  setSession: (userId: string | null, tokens: TokenPair) => void;
  hydrate: () => Promise<void>;
  logout: () => Promise<void>;
  expire: () => void;
}

/**
 * The `sub` claim out of a JWT, without trusting its shape.
 *
 * `JSON.parse` returns `any`, and reading `.sub` off it is an unchecked hop
 * into untyped data — the value comes from a token, so "it will be an object
 * with a string sub" is an assumption about something the client did not build.
 * Narrowed explicitly instead: anything that is not an object with a string
 * `sub` is treated as no session, which is the safe direction to be wrong in.
 *
 * Not a verification step — the server checks the signature. This only reads a
 * claim for display and routing.
 */
function decodeSub(token: string): string | null {
  try {
    const [, payload] = token.split('.');
    if (!payload) return null;
    const json: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof json !== 'object' || json === null) return null;
    const sub = (json as { sub?: unknown }).sub;
    return typeof sub === 'string' ? sub : null;
  } catch {
    return null;
  }
}

export const useAuth = create<AuthState>((set, get) => ({
  authenticated: false,
  userId: null,
  hydrated: false,

  setSession: (userId, tokens) => {
    setAccessToken(tokens.accessToken);
    setRefreshToken(tokens.refreshToken);
    set({ authenticated: true, userId: userId ?? decodeSub(tokens.accessToken) });
  },

  hydrate: async () => {
    const rt = getRefreshToken();
    if (!rt) {
      set({ hydrated: true });
      return;
    }
    try {
      const t = await api.post<TokenPair>('/auth/refresh', { refreshToken: rt }, false);
      setAccessToken(t.accessToken);
      setRefreshToken(t.refreshToken);
      set({ authenticated: true, userId: decodeSub(t.accessToken), hydrated: true });
    } catch {
      setRefreshToken(null);
      set({ authenticated: false, hydrated: true });
    }
  },

  logout: async () => {
    try {
      await api.post('/auth/logout', { refreshToken: getRefreshToken() });
    } catch {
      /* ignore */
    }
    setAccessToken(null);
    setRefreshToken(null);
    set({ authenticated: false, userId: null });
  },

  /**
   * The session ended on its own — the refresh token expired or was revoked.
   *
   * Distinct from `logout`: there is no point calling `/auth/logout` with a
   * credential the server has already rejected, and the user did not ask for
   * this, so the route guard sends them to sign in rather than to the marketing
   * page. Marks `hydrated` so the guard acts immediately instead of waiting for
   * a hydration that already happened.
   */
  expire: () => {
    // Idempotent, and that matters more than it looks. This fires from the API
    // client on every authenticated 401 whose refresh also failed — which, when
    // a session really has ended, is *every request the page makes*. Writing
    // state unconditionally re-rendered the whole app from the layout down on
    // each one, which re-ran the queries, which produced more 401s. The result
    // was a renderer pinned at 100% and screenshots timing out after 30s.
    if (!get().authenticated) return;
    setAccessToken(null);
    setRefreshToken(null);
    set({ authenticated: false, userId: null, hydrated: true });
  },
}));

// Wired once, at module load: any authenticated 401 whose refresh also fails
// now ends the session instead of leaving the app signed-in but non-functional.
setOnSessionExpired(() => useAuth.getState().expire());

export { getAccessToken };
