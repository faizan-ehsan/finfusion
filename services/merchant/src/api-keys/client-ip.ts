import { BlockList, isIP } from 'node:net';

/**
 * The address a request really came from, for an API key's IP allowlist.
 *
 * ## Why X-Forwarded-For is trusted only from the gateway
 *
 * Every public request reaches this service through the gateway, so the socket
 * peer is the gateway and the client's address is in `X-Forwarded-For`, which
 * the gateway *appends* to. Anyone can send that header, though: a request
 * reaching the service directly with `X-Forwarded-For: 203.0.113.9` would
 * otherwise pass an allowlist of `203.0.113.9` from anywhere.
 *
 * So the header counts only when the socket peer is a trusted proxy (loopback
 * by default — the gateway runs beside the services), and then only its **last**
 * entry — the one the gateway wrote. Earlier entries are whatever the client
 * claimed and are ignored.
 */
export function clientIp(socketIp: string | undefined, forwardedFor: string | string[] | undefined, trusted = defaultTrusted): string {
  const peer = normalise(socketIp ?? '');
  if (!trusted(peer)) return peer;
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const hops = header.split(',').map((h) => normalise(h.trim())).filter((h) => isIP(h) !== 0);
  return hops.at(-1) ?? peer;
}

function defaultTrusted(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1';
}

/** `::ffff:10.0.0.1` → `10.0.0.1`, so IPv4 allowlist entries match IPv4 clients on a dual-stack socket. */
export function normalise(ip: string): string {
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

/**
 * Parses allowlist entries — single addresses or CIDR ranges, IPv4 or IPv6 —
 * refusing anything malformed with the entry named, so a typo is a 400 at save
 * time rather than a key that silently accepts nobody.
 */
export function parseAllowlist(entries: string[]): { list: BlockList; normalised: string[] } {
  const list = new BlockList();
  const normalised: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    const [addr, bitsRaw] = entry.split('/');
    const family = isIP(addr ?? '');
    if (!addr || family === 0) throw new Error(`"${raw}" is not an IP address or CIDR range`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (bitsRaw === undefined) {
      list.addAddress(addr, type);
      normalised.push(addr);
      continue;
    }
    const bits = Number(bitsRaw);
    const max = family === 4 ? 32 : 128;
    if (!/^\d{1,3}$/.test(bitsRaw) || bits < 0 || bits > max) throw new Error(`"${raw}" has an invalid prefix length`);
    // A /0 is "everyone", which is what an empty list already means — and a
    // merchant typing it probably meant something narrower.
    if (bits === 0) throw new Error(`"${raw}" allows every address; leave the list empty instead`);
    list.addSubnet(addr, bits, type);
    normalised.push(`${addr}/${bits}`);
  }
  return { list, normalised };
}

/** Whether `ip` is allowed. An empty allowlist allows every address. */
export function allowed(ip: string, entries: string[]): boolean {
  if (entries.length === 0) return true;
  const family = isIP(ip);
  if (family === 0) return false;
  try {
    return parseAllowlist(entries).list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    // A stored entry that no longer parses admits nobody rather than everybody.
    return false;
  }
}
