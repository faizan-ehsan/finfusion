#!/usr/bin/env node
/**
 * Every service's published OpenAPI document is OpenAPI 3.1, and *valid* 3.1.
 *
 *   node scripts/verify-openapi.mjs
 *
 * The Shared Context Block: "every service ships OpenAPI 3.1". Until the Phase 6
 * audit every service served 3.0.0 — the version `@nestjs/swagger` generates —
 * recorded as open since P5.10, because relabelling the document would have
 * made a 3.1 claim the document did not meet. The platform now converts it
 * (`services/platform-service-template/src/openapi31.ts`); this gate reads what
 * each running service actually serves at `/api/docs-json` and validates it
 * against the official 3.1 schema — a version string is not evidence.
 */
import { Validator } from '@seriousme/openapi-schema-validator';
import { serviceUrl } from './ports.mjs';

const SERVICES = [
  ['auth', 3002],
  ['identity-kyc', 3003],
  ['user-profile', 3004],
  ['notification', 3005],
  ['money', 3006],
  ['payments', 3007],
  ['card-issuing', 3008],
  ['merchant', 3009],
  ['engagement', 3010],
];

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

console.log('\nFinFusion — OpenAPI 3.1 per service (Shared Context; doc 12 §1)\n');

for (const [name, port] of SERVICES) {
  const base = serviceUrl(name, port);
  let doc = null;
  try {
    const res = await fetch(`${base}/api/docs-json`, { signal: AbortSignal.timeout(10_000) });
    doc = res.ok ? await res.json() : null;
    if (!res.ok) check(`${name} serves its OpenAPI document`, false, `HTTP ${res.status}`);
  } catch (e) {
    check(`${name} serves its OpenAPI document`, false, e.message);
  }
  if (!doc) continue;
  const paths = Object.keys(doc.paths ?? {}).length;
  const validator = new Validator();
  const result = await validator.validate(doc);
  const nullable = JSON.stringify(doc).includes('"nullable"');
  check(
    `${name}: OpenAPI ${doc.openapi}, valid against the 3.1 schema`,
    doc.openapi === '3.1.0' && result.valid === true && !nullable,
    result.valid ? `${paths} paths` : JSON.stringify(result.errors).slice(0, 300),
  );
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${SERVICES.length - failures}/${SERVICES.length} services\n`);
process.exit(failures === 0 ? 0 : 1);
