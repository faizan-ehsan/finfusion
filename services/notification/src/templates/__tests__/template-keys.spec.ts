import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMPLATES, render } from '../templates.js';

/**
 * Every template key a service asks for must exist here.
 *
 * ## Why this is worth a test
 *
 * `render()` falls back to the `generic` template for a key it does not know,
 * and `generic` interpolates `{{title}}` and `{{body}}` — variables no relay
 * sends, because every relay sends the variables its *own* template needs. So a
 * mistyped or missing key does not fail. It renders a notification with an empty
 * title and an empty body, stores it, pushes it, and reports success.
 *
 * That is the worst of the three possible behaviours. An exception would be
 * noticed; a sensible default would be harmless; a blank message delivered
 * successfully looks like the notification system working, and the only person
 * who finds out is the user staring at an empty row.
 *
 * All keys happened to match when this was written. Nothing was keeping them
 * that way, and P4.4 had just added three more.
 *
 * ## How keys are found
 *
 * Two shapes, because there are two producers and they were written
 * differently: the payments relay names a key inline at each `notify()` call,
 * and the money relay maps topics to keys in a table. Both are matched rather
 * than one being refactored to the other — a test should read the code that
 * exists, not require the code to be reshaped for its convenience.
 */

const SERVICES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue;
      sourceFiles(full, found);
    } else if (name.endsWith('.ts')) {
      found.push(full);
    }
  }
  return found;
}

/** Every template key requested anywhere in the repo's services. */
function requestedKeys(): Map<string, string> {
  const keys = new Map<string, string>(); // key -> where it came from

  for (const service of readdirSync(SERVICES)) {
    let files: string[];
    try {
      files = sourceFiles(join(SERVICES, service, 'src'));
    } catch {
      continue;
    }

    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      // Only files that actually talk to the notification service.
      if (!src.includes('templateKey') && !/\bnotify\s*\(/.test(src)) continue;

      // `this.notify(userId, 'pay.p2p.sent', { ... })`
      for (const m of src.matchAll(/\bnotify\s*\([^,)]+,\s*'([a-z][a-z0-9_.]*\.[a-z0-9_.]+)'/g)) {
        keys.set(m[1], `${service}: ${file.split(/[\\/]/).pop()}`);
      }

      // A topic -> template table: `[TOPICS.x]: 'fx.converted',`
      const table = /const\s+\w*TEMPLATE\w*\s*:[^=]*=\s*\{([\s\S]*?)\};/g;
      for (const block of src.matchAll(table)) {
        for (const m of block[1].matchAll(/:\s*'([a-z][a-z0-9_.]*\.[a-z0-9_.]+)'/g)) {
          keys.set(m[1], `${service}: ${file.split(/[\\/]/).pop()}`);
        }
      }

      // A ternary picking between two keys, either inline in the call —
      //   `notify(u, purchase ? 'voucher.purchased' : 'voucher.redeemed', {…})`
      // — or one step removed:
      //   `const template = to === 'settled' ? 'transfer.bank.settled' : '…';`
      //
      // Added in P4.6 after the reverse check below showed four live keys that
      // no shape here could see. Matched as a bare pair rather than anchored to
      // `notify(`, because the second form puts the literals on a different
      // line from the call and anchoring would find only half of them.
      for (const m of src.matchAll(
        /\?\s*'([a-z][a-z0-9_.]*\.[a-z0-9_.]+)'\s*:\s*'([a-z][a-z0-9_.]*\.[a-z0-9_.]+)'/g,
      )) {
        const where = `${service}: ${file.split(/[\\/]/).pop()}`;
        keys.set(m[1], where);
        keys.set(m[2], where);
      }

      // A request body built in place: `{ userId, templateKey: 'kyc.review_overdue', … }`
      // — the identity service's reviewer reminder and the digest (Phase 0–7
      // audit), which call the send endpoint directly rather than through a relay.
      for (const m of src.matchAll(/templateKey:\s*'([a-z][a-z0-9_.]*\.[a-z0-9_.]+)'/g)) {
        keys.set(m[1], `${service}: ${file.split(/[\\/]/).pop()}`);
      }
    }
  }
  return keys;
}

const requested = requestedKeys();

/**
 * Templates with no producer in this repository, and why that is correct.
 *
 * Every entry needs a reason about what the template is *for*. The bar: a
 * sender that legitimately cannot appear in a source scan. "I could not find
 * it" is not a reason — that is the finding, not the exemption.
 */
const UNREQUESTED: Record<string, string> = {
  generic:
    'The deliberate fallback. Callers pass their own title and body, so no ' +
    'service names it as a template key — and `render()` reaches for it by ' +
    'name, which is the one call site a scan for senders will never find.',

  // The four below are a different kind of entry from `generic`, and the
  // difference matters: `generic` is correct as it stands, these are **not yet
  // wired**. They were written in M01 alongside the notification service, and
  // the services that should send them — auth for the security pair,
  // identity-kyc for the tier pair — publish domain events but have no relay
  // that turns one into a notification. Only the payments and money services
  // have relays today.
  //
  // Listed rather than deleted because the templates are right and the wiring
  // is the missing half; deleting them would turn a visible gap into a silent
  // one and cost the translation work again. Tracked in `docs/known-gaps.md`.
  // `security.otp` left this list in the Phase 0–7 audit: auth now emails its
  // codes through the notification service (`NotificationServiceAdapter`).
  'security.login':
    'No producer. Nothing watches for a new-device sign-in yet; the alert is ' +
    'M06 security-centre work.',
  'kyc.approved':
    'No producer. identity-kyc publishes `kyc.approved` and the money service ' +
    'consumes it for demo funding, but no relay turns it into a notification.',
  'kyc.rejected': 'No producer, for the same reason as `kyc.approved`.',
};

describe('notification templates cover every key a service sends', () => {
  it('found the keys to check', () => {
    // Without this, a broken path or a changed call shape would make the
    // assertion below pass by iterating nothing — which is exactly the failure
    // mode this whole file exists to prevent.
    expect(requested.size, 'no template keys found in any service').toBeGreaterThan(8);
    expect([...requested.keys()]).toContain('pay.p2p.sent');
  });

  it('defines a template for every key', () => {
    const missing = [...requested.entries()]
      .filter(([key]) => !(key in TEMPLATES))
      .map(([key, where]) => `${key}  (sent by ${where})`);

    expect(
      missing,
      'these keys would render as an empty title and an empty body, and deliver successfully',
    ).toEqual([]);
  });

  it('has no template that nothing in the repo asks for', () => {
    /*
     * The reverse direction, and it earns its place by catching a different
     * bug from the one above.
     *
     * P4.6 added four remittance templates and a producer that selected among
     * them with `const key = {…}[status]` — a third call shape neither regex
     * matches. Every test here still passed. The keys were correct, the
     * templates were correct, and the gate was simply blind to them: it could
     * no longer have told the difference between a working pair and a template
     * pointing at nothing.
     *
     * So this asserts the scanner can *see* every template it is meant to
     * police. It fails either when a template is genuinely dead, or when a
     * producer is written in a shape the scanner cannot read — and the second
     * is the one worth being told about, because it is silent.
     */
    const unreachable = Object.keys(TEMPLATES).filter(
      (key) => !(key in UNREQUESTED) && !requested.has(key),
    );
    expect(
      unreachable,
      'either these templates are dead, or their sender is written in a shape ' +
        'requestedKeys() cannot see — check the producer before deleting anything',
    ).toEqual([]);

    // And the exclusions must still be needed, or they become stale precedent.
    for (const key of Object.keys(UNREQUESTED)) {
      expect(TEMPLATES, `${key} is excluded but no longer exists`).toHaveProperty(key);
    }
  });

  it('gives every template both languages and no empty strings', () => {
    // The app is bilingual by design (P3.10). A template with an English title
    // and a blank Urdu one is the same silent-blank failure in one locale.
    for (const [key, tpl] of Object.entries(TEMPLATES)) {
      for (const locale of ['en', 'ur'] as const) {
        expect(tpl[locale]?.title?.length, `${key}.${locale}.title`).toBeGreaterThan(0);
        expect(tpl[locale]?.body?.length, `${key}.${locale}.body`).toBeGreaterThan(0);
      }
    }
  });

  it('leaves no placeholder unfilled when given the variables it asks for', () => {
    // A template naming {{beneficiary}} while its sender passes `payee` renders
    // a sentence with a hole in it. Feeding each template exactly the variables
    // it declares proves the interpolation covers them.
    for (const [key, tpl] of Object.entries(TEMPLATES)) {
      for (const locale of ['en', 'ur'] as const) {
        const text = `${tpl[locale].title} ${tpl[locale].body}`;
        const vars = Object.fromEntries(
          [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => [m[1], 'X']),
        );
        const out = render(key, locale, vars);
        expect(`${out.title} ${out.body}`, `${key}.${locale}`).not.toMatch(/\{\{/);
      }
    }
  });

  it('still renders something for an unknown key, but nothing pretending to be a message', () => {
    // The fallback stays — some callers legitimately send `generic` with their
    // own title and body. What must not happen is a *silent* blank, so the
    // guarantee this test pins is that an unknown key with no vars produces
    // empty strings, which the check above ensures no real template can.
    const out = render('no.such.template', 'en', {});
    expect(out.title).toBe('');
    expect(out.body).toBe('');
  });
});
