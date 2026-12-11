/** @type {import('next').NextConfig} */
const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:8080';

const nextConfig = {
  reactStrictMode: true,
  /*
   * The gateway's origin, for the one thing the rewrite below cannot carry: a
   * WebSocket. `next start` proxies HTTP through `rewrites()` but not upgrades,
   * so a socket.io client on same-origin `/ws/notifications` timed out while
   * the same socket straight to the gateway connected (P5.11 probe). Sockets
   * therefore go to the gateway directly — it sends `Access-Control-Allow-Origin:
   * *` and the notification gateway allows any origin, and the token travels in
   * the handshake, not a cookie.
   */
  env: { NEXT_PUBLIC_GATEWAY_URL: GATEWAY },
  transpilePackages: ['@finfusion/ui'],
  /*
   * Security headers on every page (doc 16 §2: "CSP/HSTS/helmet"). The services
   * have had helmet since Phase 0; the web app had none, which the Phase 6
   * threat model found on the page that matters most: any site could put the
   * hosted checkout (`/checkout/<id>`) in an invisible frame over its own button
   * and have a signed-in customer click "Pay" without seeing it.
   *
   * - **Framing**: same-origin only. Never `'none'` — the receipt and invoice
   *   PDFs are shown in an `<object>` from a same-origin blob. The SDK opens
   *   checkout in a popup, never a frame, so no shop needs to frame us.
   * - **Referrer**: checkout, invoice and subscription URLs carry an id or a
   *   bearer token in the path. A link out of them (the business's website, its
   *   terms) must send the origin only, never the path.
   * - **Permissions**: the camera for the scanner, from this origin only; no
   *   microphone or location anywhere.
   * - **HSTS** is the TLS terminator's (Caddy) — sent over plain HTTP it means
   *   nothing. A full script/style CSP is recorded in known-gaps: Next's inline
   *   runtime needs nonces, which is its own piece of work.
   */
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  async rewrites() {
    // Same-origin API: browser hits /api/* on :3000, Next proxies to the gateway.
    return [
      { source: '/api/:path*', destination: `${GATEWAY}/api/:path*` },
      { source: '/ws/:path*', destination: `${GATEWAY}/ws/:path*` },
    ];
  },
};

export default nextConfig;
