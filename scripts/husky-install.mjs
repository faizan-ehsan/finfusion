/**
 * Cross-platform, non-fatal Husky setup.
 * Installs git hooks when Husky is available and we're in a git repo; otherwise
 * exits 0 quietly so `pnpm install` never fails in CI or on fresh clones.
 */
import { execSync } from 'node:child_process';

try {
  execSync('husky', { stdio: 'inherit' });
} catch {
  // Husky not installed / not a git repo / unsupported env — that's fine.
  process.exit(0);
}
