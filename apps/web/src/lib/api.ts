'use client';

/**
 * Typed API client. Calls same-origin `/api/v1/*` (Next rewrites → gateway).
 * Access token is held in memory; refresh token in localStorage (dev). On a 401
 * it attempts a single silent refresh, then retries. Errors surface the uniform
 * envelope's message.
 */

let accessToken: string | null = null;
const REFRESH_KEY = 'ff_refresh';

/**
 * Called once when an authenticated request 401s and the refresh also fails.
 *
 * A callback rather than an import of the auth store, so this module stays free
 * of React and of a circular dependency: the store already imports from here.
 */
let onSessionExpired: (() => void) | undefined;
export function setOnSessionExpired(fn: (() => void) | undefined): void {
  onSessionExpired = fn;
}

export function setAccessToken(token: string | null): void {
  accessToken = token;
}
export function getAccessToken(): string | null {
  return accessToken;
}
export function setRefreshToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  if (token) localStorage.setItem(REFRESH_KEY, token);
  else localStorage.removeItem(REFRESH_KEY);
}
export function getRefreshToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(REFRESH_KEY);
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /**
     * Per-item detail from the error envelope.
     *
     * `row` and `value` were added after a live walk: the payouts 422 answers
     * `{ field, issue, row, value }` per rejected CSV row, and screen 46 renders
     * all four. Declaring only `field` and `issue` meant the screen reached for
     * properties the type said did not exist, and the honest options were a cast
     * or the truth. This is the truth — the server has always sent them.
     *
     * Both stay optional because most errors are not per-row.
     */
    public readonly details?: Array<{
      field?: string;
      issue: string;
      row?: number;
      value?: string;
    }>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  headers?: Record<string, string>;
  _retried?: boolean;
}

async function raw<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...opts.headers,
  };
  if (opts.auth && accessToken) headers.authorization = `Bearer ${accessToken}`;

  const res = await fetch(`/api/v1${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  if (res.status === 401 && opts.auth && !opts._retried) {
    const refreshed = await tryRefresh();
    if (refreshed) return raw<T>(path, { ...opts, _retried: true });
    // Refresh failed, so the session is genuinely over. Say so, rather than
    // letting a 401 surface as an ordinary request error: without this the app
    // kept rendering its signed-in shell while every call failed underneath —
    // an endless skeleton on /send, and no way to tell that the fix was to sign
    // in again. Announced rather than acted on here, because this module knows
    // nothing about routing or React.
    onSessionExpired?.();
  }

  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;

  if (!res.ok) {
    const env = data as { error?: { code?: string; message?: string; details?: [] } } | null;
    throw new ApiError(
      res.status,
      env?.error?.code ?? 'error',
      env?.error?.message ?? `Request failed (${res.status})`,
      env?.error?.details,
    );
  }
  return data as T;
}

/** Exchange the stored refresh token for a fresh access token. */
export async function refreshSession(): Promise<boolean> {
  return tryRefresh();
}

async function tryRefresh(): Promise<boolean> {
  const rt = getRefreshToken();
  if (!rt) return false;
  try {
    const res = await fetch('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: rt }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { accessToken: string; refreshToken: string };
    accessToken = data.accessToken;
    setRefreshToken(data.refreshToken);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fetch a binary document with the bearer token attached.
 *
 * Needed because `raw` parses JSON, and a PDF is not JSON — so receipt and
 * statement downloads were reaching for a bare `fetch`, which sends no
 * `Authorization` header at all. The receipt button did exactly that, got 401 on
 * every attempt, and because 401 is neither the 200 it waits for nor the 409 it
 * gives up on, it retried twelve times and then went quiet. The button appeared
 * to do nothing.
 *
 * Returns the response so the caller can distinguish 200 from the 202 that means
 * "still being generated" — that difference is the whole reason the caller polls.
 */
export async function fetchDocument(path: string): Promise<Response> {
  return fetch(`/api/v1${path}`, {
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
  });
}

export const api = {
  get: <T>(p: string, auth = true) => raw<T>(p, { auth }),
  post: <T>(p: string, body?: unknown, auth = true, headers?: Record<string, string>) =>
    raw<T>(p, { method: 'POST', body, auth, headers }),
  put: <T>(p: string, body?: unknown, auth = true) => raw<T>(p, { method: 'PUT', body, auth }),
  patch: <T>(p: string, body?: unknown, auth = true) => raw<T>(p, { method: 'PATCH', body, auth }),
  del: <T>(p: string, auth = true) => raw<T>(p, { method: 'DELETE', auth }),
};
