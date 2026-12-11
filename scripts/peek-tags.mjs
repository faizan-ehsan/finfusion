/**
 * Probes the internal tags endpoint directly.
 *
 * `ProfileClient.tags` fails soft by design — a missing tag should not take down
 * a recents list — which is exactly why a broken route shows up as `tag: null`
 * rather than as an error. This asks the service straight out.
 */
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(
  readFileSync(new URL('../.env', import.meta.url), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i), l.slice(i + 1)];
    }),
);

const base = env.USER_PROFILE_SERVICE_URL ?? 'http://localhost:3004';
const ids = process.argv.slice(2).join(',');

for (const path of ['tags', 'display-names']) {
  const url = `${base}/api/v1/internal/profile/${path}?ids=${encodeURIComponent(ids)}`;
  const res = await fetch(url, { headers: { 'x-internal-key': env.INTERNAL_API_KEY } });
  console.log(`${path} -> ${res.status}`, (await res.text()).slice(0, 300));
}
