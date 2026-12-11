/**
 * Where to send someone after they sign in, from a `?next=` they arrived with.
 *
 * Only a path on this site is honoured. A `next` that is a full URL, a
 * protocol-relative `//evil.example`, a backslash trick (`/\evil.example`, which
 * some browsers normalise to `//`), or anything with a scheme is an open
 * redirect — the textbook way to make a phishing link look like it came from
 * FinFusion's own sign-in page — and falls back to `fallback`.
 *
 * The hosted checkout is the reason this exists: "Sign in to pay" must bring the
 * customer back to the checkout they were paying, not drop them on /home.
 */
export function safeNextPath(raw: string | null | undefined, fallback = '/home'): string {
  if (!raw) return fallback;
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return fallback;
  }
  const hasControl = [...path].some((c) => c.charCodeAt(0) < 32);
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || hasControl) return fallback;
  // Parse against a placeholder origin: if the result leaves that origin, the
  // path was not a path.
  try {
    const url = new URL(path, 'https://finfusion.invalid');
    if (url.origin !== 'https://finfusion.invalid') return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

/** The `next` this page was opened with, if any — read at the moment of use, not at render. */
export function nextFromLocation(fallback = '/home'): string {
  if (typeof window === 'undefined') return fallback;
  return safeNextPath(new URLSearchParams(window.location.search).get('next'), fallback);
}
