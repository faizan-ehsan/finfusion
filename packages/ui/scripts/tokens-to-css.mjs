/**
 * Generates CSS custom properties (light + dark) from tokens.json.
 * Output: packages/ui/src/styles/tokens.css  (imported by web apps).
 * Keeps design tokens as the single source of truth — never hand-edit the CSS.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tokens = JSON.parse(readFileSync(join(root, 'tokens.json'), 'utf8'));

const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

function colorVars(scheme) {
  return Object.entries(scheme)
    .map(([k, v]) => `    --color-${kebab(k)}: ${v};`)
    .join('\n');
}

const t = tokens;
const space = Object.entries(t.space).map(([k, v]) => `    --space-${k.replace('.', '_')}: ${v}px;`).join('\n');
const radius = Object.entries(t.radius).map(([k, v]) => `    --radius-${k}: ${v}px;`).join('\n');
const elevation = Object.entries(t.elevation).map(([k, v]) => `    --elevation-${k}: ${v};`).join('\n');
const durations = Object.entries(t.motion.duration).map(([k, v]) => `    --duration-${k}: ${v}ms;`).join('\n');

const css = `/* AUTO-GENERATED from tokens.json — do not edit by hand. Run: pnpm --filter @finfusion/ui gen:css */
:root {
${colorVars(t.color.light)}
${space}
${radius}
${elevation}
${durations}
    --easing-standard: ${t.motion.easing.standard};
    --font-sans: ${t.font.family.sans};
    --font-urdu: ${t.font.family.urdu};
    --font-mono: ${t.font.family.mono};
}

.dark {
${colorVars(t.color.dark)}
}

@media (prefers-reduced-motion: reduce) {
  :root { --duration-fast: 0ms; --duration-base: 0ms; --duration-slow: 0ms; }
}
`;

mkdirSync(join(root, 'src', 'styles'), { recursive: true });
writeFileSync(join(root, 'src', 'styles', 'tokens.css'), css);
console.log('✓ Generated packages/ui/src/styles/tokens.css from tokens.json');
