import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { buildRoutes, type RouteConfig } from './routes.js';

/**
 * FinFusion API gateway. Responsibilities:
 *  - inject/propagate x-request-id (traceId) on every request
 *  - basic security headers + a coarse gateway-level rate limit
 *  - reverse-proxy /api/v1/<service>/* to the owning service
 *  - expose /health and a docs index at /api/docs
 * Per-endpoint authn/z and validation live in the services (defense in depth).
 *
 * Built by a function rather than at import time (Phase 0–7 audit) so the
 * behaviour above can be tested: until then the gateway's only test read the
 * route table, and the CORS, trace-id, rate-limit, 502 and WebSocket paths —
 * every one of which has broken once — had never run under a test.
 */
export interface GatewayOptions {
  /** Requests per IP per window before a 429. */
  maxPerWindow?: number;
  windowMs?: number;
  now?: () => number;
}

export interface Gateway {
  app: Express;
  routes: RouteConfig[];
  /** Wire WebSocket upgrades onto the server the app listens on. */
  attachUpgrades: (server: Server) => void;
}

export function createGateway(env: NodeJS.ProcessEnv, opts: GatewayOptions = {}): Gateway {
  const app = express();
  const WINDOW_MS = opts.windowMs ?? 60_000;
  const MAX = opts.maxPerWindow ?? 600;
  const now = opts.now ?? Date.now;

  app.disable('x-powered-by');
  app.use(helmet());

  // Dev CORS: allow the local web/mobile origins to call the gateway directly.
  // Tokens travel in the Authorization header (no cookies), so '*' is safe here.
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    // `idempotency-key` is required on every money route in the platform. Without
    // it here, a browser calling the gateway cross-origin (the Flutter web
    // preview does) would fail the preflight for every one of them. Same-origin
    // callers — the Next.js app through its rewrite — never preflight, which is
    // why this went unnoticed. `x-internal-key` is deliberately absent: it is a
    // service-to-service secret and has no business crossing the edge.
    res.setHeader(
      'Access-Control-Allow-Headers',
      'content-type,authorization,x-request-id,idempotency-key',
    );
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Request-id / traceId propagation.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = req.header('x-request-id') || randomUUID();
    req.headers['x-request-id'] = traceId;
    res.setHeader('x-request-id', traceId);
    next();
  });

  // Very coarse in-memory rate limit (per-IP). Fine-grained limits live per service.
  const hits = new Map<string, { count: number; reset: number }>();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? 'unknown';
    const t = now();
    // Expired windows are swept once the table grows (Phase 0–7 audit): the map
    // was only ever added to, so every address that ever called the gateway
    // stayed in memory for the life of the process.
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (t > v.reset) hits.delete(k);
    }
    let entry = hits.get(ip);
    if (!entry || t > entry.reset) {
      entry = { count: 0, reset: t + WINDOW_MS };
      hits.set(ip, entry);
    }
    entry.count += 1;

    // api-standards §5: every response advertises the caller's budget, not just
    // the 429. A client can then back off *before* being rejected.
    res.setHeader('X-RateLimit-Limit', MAX);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, MAX - entry.count));
    res.setHeader('X-RateLimit-Reset', Math.ceil(entry.reset / 1000)); // unix seconds

    if (entry.count > MAX) {
      res.setHeader('Retry-After', Math.ceil((entry.reset - t) / 1000));
      res.status(429).json({
        error: {
          code: 'rate_limited',
          message: 'Too many requests.',
          traceId: req.headers['x-request-id'],
        },
      });
      return;
    }
    next();
  });

  // Health + docs index.
  //
  // `/health/live` and `/health/ready` are the paths every other service answers,
  // and the ones a probe configuration written once for the platform will ask
  // for. The gateway only had `/health` until P5.10, which `verify-health.mjs`
  // reported as a 404 on its first run. `/health` stays for anything already
  // pointed at it.
  //
  // Readiness here is deliberately the same as liveness. The gateway holds no
  // state and owns no database; tying its readiness to the upstream services
  // would take the whole edge out of rotation when one service is down, turning a
  // partial outage into a total one. Each service reports its own readiness.
  const healthy = (_req: Request, res: Response) =>
    res.json({ status: 'ok', service: 'api-gateway' });
  app.get('/health', healthy);
  app.get('/health/live', healthy);
  app.get('/health/ready', healthy);

  const routes = buildRoutes(env);
  app.get('/api/docs', (_req, res) =>
    res.json({
      gateway: 'FinFusion API Gateway',
      services: routes.map((r) => ({ prefix: r.prefix, docs: `${r.target}/api/docs` })),
    }),
  );

  // Reverse proxies (registered before any body parser so payloads stream through).
  // Mounted at root with a pathFilter so the FULL original path (e.g.
  // /api/v1/auth/signup) is forwarded unchanged to the owning service.
  const wsProxies: Array<{
    prefix: string;
    upgrade: NonNullable<ReturnType<typeof createProxyMiddleware>['upgrade']>;
  }> = [];
  for (const route of routes) {
    const proxy = createProxyMiddleware({
      target: route.target,
      changeOrigin: true,
      // Append the caller's address to X-Forwarded-For (M06). A merchant API key
      // can be locked to an IP allowlist, and without this every request reaches
      // the service from the gateway's own address — so an allowlist could only
      // ever be "127.0.0.1" or useless. The service trusts the *last* entry, the
      // one the gateway appended, and only when the hop really is the gateway.
      xfwd: true,
      ws: route.ws ?? false,
      pathFilter: (path: string) => path === route.prefix || path.startsWith(`${route.prefix}/`),
      on: {
        proxyRes: (proxyRes) => {
          proxyRes.headers['access-control-allow-origin'] = '*';
        },
        error: (_err, req, res) => {
          // A WebSocket failure hands over the raw socket, which has no
          // `writeHead`; there is nothing to answer it with, so it is closed.
          const r = res as Response & { destroy?: () => void };
          if (typeof r.writeHead !== 'function') {
            r.destroy?.();
            return;
          }
          if (r.headersSent) {
            r.end();
            return;
          }
          r.writeHead(502, { 'Content-Type': 'application/json' });
          r.end(
            JSON.stringify({
              error: {
                code: 'service_unavailable',
                message: 'Upstream unavailable.',
                traceId: (req as Request).headers['x-request-id'],
              },
            }),
          );
        },
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- http-proxy-middleware declares its handler as Promise<void> while Express expects void. The library awaits its own work and ends the response itself; there is no promise here for us to hold. Scoped to this call so a genuinely floating promise elsewhere still reports.
    app.use(proxy);
    if (route.ws && proxy.upgrade) wsProxies.push({ prefix: route.prefix, upgrade: proxy.upgrade });
  }

  // Anything no prefix claimed, in the platform's error envelope rather than
  // Express's HTML "Cannot GET" page (doc 12 §3).
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: {
        code: 'not_found',
        message: 'No route for this path.',
        traceId: req.headers['x-request-id'],
      },
    });
  });

  /*
   * WebSocket upgrades, wired explicitly (P5.11).
   *
   * `ws: true` alone is not enough in http-proxy-middleware 3: the proxy only
   * subscribes to the server's `upgrade` event lazily, from inside the first
   * *HTTP* request that passes through it — it needs that request to find the
   * server object. A socket.io client using the websocket transport never sends
   * one; it opens with the upgrade. So `/ws/notifications` answered nothing
   * through the gateway, and every client that went through the edge — the
   * web's payout-batch socket since P4, and the P5.11 notification sockets on
   * web and mobile — timed out, while the same socket straight to :3005 worked.
   * The payout screen hid it behind its polling floor.
   *
   * Found by the P5.11 Playwright test that waits for a push to pop up, and
   * confirmed with a probe connecting to :3005 (connected), :8080 and :3000
   * (both timed out). The library exposes `upgrade` for exactly this, and
   * guards against double handling if it later subscribes itself.
   */
  const attachUpgrades = (server: Server) => {
    server.on('upgrade', (req, socket, head) => {
      const url = req.url ?? '';
      const hit = wsProxies.find(
        (p) => url === p.prefix || url.startsWith(`${p.prefix}/`) || url.startsWith(`${p.prefix}?`),
      );
      if (hit) {
        // The server hands every upgrade a `Duplex`; for an HTTP server it is the
        // connection's `net.Socket`, which is what the proxy expects.
        hit.upgrade(req, socket as Socket, head);
      } else {
        socket.destroy();
      }
    });
  };

  return { app, routes, attachUpgrades };
}
