import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { performance } from 'node:perf_hooks';

/**
 * The one HTTP request this service makes on a merchant's say-so.
 *
 * A webhook URL is an address a stranger typed, and this service will POST to
 * it from inside the platform's network. That is the textbook SSRF: point it at
 * `http://10.0.0.5:3006/api/v1/...` or a cloud metadata address and the
 * platform makes the request for you. So:
 *
 * - **The address is checked when the socket connects, not only when the URL is
 *   saved.** A hostname that resolved to a public address at registration can
 *   resolve to `127.0.0.1` a minute later (DNS rebinding). The check is a
 *   `lookup` hook on the request itself, so the address checked is the address
 *   connected to. An IP literal never reaches `lookup`, so it is checked first.
 * - **Redirects are not followed.** A 302 to an internal address would undo the
 *   check above; a 3xx is reported as a failure that says where it pointed.
 * - **The response is read to its first kilobyte, within the timeout,** so a
 *   receiver that streams forever or answers slowly cannot tie the dispatcher up.
 *
 * `allowLocal` (`MERCHANT_WEBHOOKS_ALLOW_LOCAL`) lifts the address check for the
 * sandbox, where the demo shop listens on this machine. It must be off anywhere
 * that is not a laptop.
 *
 * Built on `node:http` rather than `fetch` for exactly one reason: `fetch`
 * offers no hook into which address it connects to.
 */

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata at .169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and broadcast
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64 — maps onto IPv4, which could be private
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['2001:db8::', 32], // documentation
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv6');
}

/** Whether connecting to this address would reach something that is not the public internet. */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 4) return PRIVATE.check(bare, 'ipv4');
  if (family === 6) {
    // An IPv4-mapped IPv6 address (`::ffff:127.0.0.1`) is the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
    if (mapped) return PRIVATE.check(mapped[1], 'ipv4');
    return PRIVATE.check(bare, 'ipv6');
  }
  return false;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

class BlockedAddressError extends Error {
  readonly code = 'EBLOCKED';
}

/** A `lookup` for `http.request` that refuses to hand back a private address. */
export function guardedLookup(allowLocal: boolean) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      const usable = allowLocal ? addresses : addresses.filter((a) => !isPrivateAddress(a.address));
      if (usable.length === 0) {
        return callback(new BlockedAddressError(`${hostname} resolves only to private addresses`), '');
      }
      if (options.all) callback(null, usable);
      else callback(null, usable[0].address, usable[0].family);
    });
  };
}

export interface TransportResult {
  /** Null when no HTTP answer arrived at all. */
  statusCode: number | null;
  /** The response body's first kilobyte, as text. */
  body: string | null;
  /** Why it failed, for a person reading the log — null on any HTTP answer. */
  error: string | null;
  /** True when retrying cannot help: the address is refused by policy. */
  permanent: boolean;
  /** Where a 3xx pointed. Reported, never followed. */
  location: string | null;
  latencyMs: number;
}

export const MAX_RESPONSE_BYTES = 1024;

function describe(e: NodeJS.ErrnoException, host: string, timeoutMs: number): string {
  switch (e.code) {
    case 'EBLOCKED':
      return `${host} is a private or internal address; webhooks are only sent to the public internet`;
    case 'ETIMEDOUT_WEBHOOK':
      return `No response within ${timeoutMs / 1000}s`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Could not resolve ${host}`;
    case 'ECONNREFUSED':
      return `Connection refused by ${host}`;
    case 'ECONNRESET':
      return 'The connection was reset before a response arrived';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `${host} is unreachable`;
    default:
      if (e.code?.startsWith('ERR_TLS') || e.code?.includes('CERT') || e.code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
        return `TLS certificate problem (${e.code})`;
      }
      return (e.message || String(e.code ?? 'request failed')).slice(0, 300);
  }
}

/** POSTs a webhook body. Never throws: every outcome is a `TransportResult`. */
export function postWebhook(
  url: string,
  headers: Record<string, string>,
  body: string,
  opts: { timeoutMs: number; allowLocal: boolean },
): Promise<TransportResult> {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  const target = new URL(url);
  const host = target.hostname.replace(/^\[|\]$/g, '');

  if (!opts.allowLocal && (isPrivateAddress(host) || host === 'localhost')) {
    return Promise.resolve({
      statusCode: null,
      body: null,
      error: describe(Object.assign(new Error('blocked'), { code: 'EBLOCKED' }), host, opts.timeoutMs),
      permanent: true,
      location: null,
      latencyMs: 0,
    });
  }

  return new Promise<TransportResult>((resolve) => {
    let settled = false;
    const finish = (r: Omit<TransportResult, 'latencyMs'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, latencyMs: elapsed() });
    };

    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(
      target,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        lookup: guardedLookup(opts.allowLocal),
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () => {
          const text = Buffer.concat(chunks)
            .toString('utf8')
            .split('\u0000')
            .join('')
            .slice(0, MAX_RESPONSE_BYTES);
          const location = typeof res.headers.location === 'string' ? res.headers.location.slice(0, 300) : null;
          finish({ statusCode: res.statusCode ?? null, body: text || null, error: null, permanent: false, location });
        };
        res.on('data', (chunk: Buffer) => {
          if (size < MAX_RESPONSE_BYTES) chunks.push(chunk.subarray(0, MAX_RESPONSE_BYTES - size));
          size += chunk.length;
          // Enough to show a person what the server said; the rest is not read.
          if (size >= MAX_RESPONSE_BYTES) res.destroy();
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', done);
      },
    );

    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT_WEBHOOK' }));
    }, opts.timeoutMs);

    req.on('error', (e: NodeJS.ErrnoException) => {
      finish({
        statusCode: null,
        body: null,
        error: describe(e, host, opts.timeoutMs),
        permanent: e.code === 'EBLOCKED',
        location: null,
      });
    });
    req.end(body);
  });
}
