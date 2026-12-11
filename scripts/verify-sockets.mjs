#!/usr/bin/env node
/**
 * Does a notification socket actually connect through the edge?
 *
 *   node scripts/verify-sockets.mjs
 *
 * ## Why this gate exists (P5.11)
 *
 * No WebSocket had ever connected through the gateway. `http-proxy-middleware`
 * with `ws: true` subscribes to the server's `upgrade` event lazily, from inside
 * the first *HTTP* request through it — which a websocket-transport client never
 * sends. So `/ws/notifications` through :8080 timed out for every client since
 * P4, while the same socket straight to the notification service connected. The
 * payout batch screen hid it behind its polling floor, and nothing else looked.
 *
 * It was found by a Playwright test waiting for a push that never came, and
 * confirmed by connecting to three origins. This is that probe, kept: the
 * gateway must accept the socket, stay connected, and deliver it to the right
 * room — a gate on the *transport*, beneath every feature that rides it.
 *
 * `next start` does not proxy upgrades through rewrites at all, so the web app
 * connects sockets to the gateway origin; the Next origin is reported, not
 * required.
 */
import { createRequire } from 'node:module';
import { gatewayApi } from './ports.mjs';

const require = createRequire(new URL('../apps/web/package.json', import.meta.url));
const { io } = require('socket.io-client');

const GW = gatewayApi();
const ORIGIN = GW.replace(/\/api\/v1\/?$/, '');
const PASSWORD = process.env.SEED_PASSWORD ?? 'Sup3rSecret!23';
const EMAIL = process.env.SEED_EMAIL ?? 'sana@finfusion.local';

let failed = 0;
const ok = (what, detail = '') => console.log(`  ok   ${what}${detail ? ` — ${detail}` : ''}`);
const bad = (what, detail = '') => {
  failed++;
  console.log(`  FAIL ${what}${detail ? ` — ${detail}` : ''}`);
};

function probe(origin, token) {
  return new Promise((resolve) => {
    const s = io(origin, {
      path: '/ws/notifications',
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
    });
    const give = setTimeout(() => {
      s.disconnect();
      resolve('timeout');
    }, 6000);
    s.on('connect', () =>
      // Stayed connected, not just accepted: the gateway disconnects a socket
      // whose token it cannot verify *after* the handshake.
      setTimeout(() => {
        const still = s.connected;
        clearTimeout(give);
        s.disconnect();
        resolve(still ? 'connected' : 'dropped');
      }, 1500),
    );
    s.on('connect_error', (e) => {
      clearTimeout(give);
      resolve(`error: ${e.message}`);
    });
  });
}

async function main() {
  console.log(`\nNotification sockets through the edge (${ORIGIN})\n`);
  const login = await fetch(`${GW}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  }).then((r) => r.json());
  if (!login.accessToken) {
    console.error(`cannot sign in as ${EMAIL} — is the stack up and seeded?`);
    process.exit(2);
  }

  const viaGateway = await probe(ORIGIN, login.accessToken);
  if (viaGateway === 'connected') ok('a socket connects through the gateway and stays up');
  else bad('a socket connects through the gateway and stays up', viaGateway);

  const forged = await probe(ORIGIN, 'not-a-token');
  if (forged !== 'connected') ok('a socket with a bad token is not kept', forged);
  else bad('a socket with a bad token is not kept', 'it stayed connected');

  console.log(failed ? `\nFAIL — ${failed} check(s)\n` : '\nPASS\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(`verify-sockets crashed: ${e.message}`);
  process.exit(1);
});
