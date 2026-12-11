#!/usr/bin/env node
/**
 * Does the web client send what the services actually accept?
 *
 * ## Why this exists
 *
 * `apps/web/src/lib/payments-ii.ts` hand-declares the body of every request. The
 * services declare the same shapes again as `class …Dto`. Nothing connected the
 * two, so TypeScript checked each against itself and pronounced both correct.
 *
 * An audit after the first P4.10 commit found three consequences of that, all in
 * code whose typecheck, lint and tests were green:
 *
 * - `autopay.create` sent `cap`. The DTO requires `maxAmount`. **Every attempt
 *   to create an auto-pay rule would have failed validation** — a screen that
 *   could not perform its only function.
 * - `payouts.approve` sent `{}`. `ApproveBatchDto` requires
 *   `decision: 'approve' | 'reject'`. The approve button on two screens, dead.
 * - `remit.create` sent `bankName`, which `CreateRemittanceDto` does not have.
 *
 * Plus a fourth, which this gate does not catch and which is noted below: the
 * *response* type `AutopayRule` claimed `cap`, `enabled`, `paused` and
 * `pauseReason` where the service returns `maxAmount`, `payDaysBefore` and a
 * three-valued `status`.
 *
 * ## How it works
 *
 * The TypeScript compiler API, not regular expressions. An earlier scanning gate
 * in this repo had to be mutation-tested twice because a regex matched its own
 * explanatory comment; parsing the real AST removes that whole class of
 * embarrassment, and these files are ordinary TypeScript.
 *
 * 1. Read every `*.controller.ts` in `services/`. For each route method, pair
 *    the full path (`@Controller('x')` + `@Post('y')`) with the class named by
 *    its `@Body()` parameter.
 * 2. Read every `*.dto.ts`. For each class, collect required (`field!:`) and
 *    optional (`field?:`) property names, following `extends` so
 *    `CreateRuleDto extends SaveRuleDto` inherits.
 * 3. Read the client. For each `api.post|patch|put(path, body)`, work out the
 *    field names it sends — from an inline object literal, or from the type
 *    annotation of the `body` parameter it forwards.
 * 4. Compare, per route.
 *
 * ## What it deliberately does not do
 *
 * It does not check response shapes. Doing that properly means comparing against
 * the service's *return* types, which are inferred rather than declared in
 * several places. That gap is real — it is how the `AutopayRule` mismatch
 * survived — and it is recorded in `docs/known-gaps.md` rather than papered over
 * with a check that would only appear to cover it.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/*
 * Exported as a function *and* runnable as a CLI.
 *
 * The other source-scanning gates in this repo (`list-envelope.spec.ts`,
 * `internal-routes.spec.ts`) are vitest specs, which is why they actually run:
 * `pnpm test` executes them on every commit. A standalone script in `scripts/`
 * runs when somebody remembers, which — on the evidence of this chunk — is not
 * reliably. So the logic lives in `checkClientContracts()`, the CLI below is a
 * thin wrapper, and `apps/web/src/lib/__tests__/client-contracts.spec.ts` calls
 * the same function.
 */

/** Every file under `dir` matching `suffix`. */
function walk(dir, suffix, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, suffix, out);
    else if (entry.endsWith(suffix)) out.push(full);
  }
  return out;
}

const parse = (file) =>
  ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

/** The string argument of a decorator, e.g. `@Post('batches/:id/approve')`. */
function decoratorArg(node, names) {
  const decorators = ts.canHaveDecorators?.(node) ? ts.getDecorators(node) : undefined;
  for (const d of decorators ?? []) {
    const call = d.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    if (!names.includes(call.expression.text)) continue;
    const [arg] = call.arguments;
    return arg && ts.isStringLiteral(arg) ? arg.text : '';
  }
  return null;
}

function hasDecorator(node, name) {
  const decorators = ts.canHaveDecorators?.(node) ? ts.getDecorators(node) : undefined;
  return (decorators ?? []).some((d) => {
    const e = d.expression;
    const id = ts.isCallExpression(e) ? e.expression : e;
    return ts.isIdentifier(id) && id.text === name;
  });
}

/**
 * Normalise `batches/:id/approve` and `` `/payouts/batches/${id}/approve` `` alike.
 * A query string is not part of the route: the merchant portal's calls carry
 * `?mode=${mode}` (test or live), which the controller reads with `@Query`.
 */
const normalise = (p) =>
  `/${p}`
    .replace(/\?.*$/, '')
    .replace(/\/+/g, '/')
    .replace(/:[A-Za-z_]\w*/g, ':p')
    .replace(/\$\{[^}]*\}/g, ':p')
    .replace(/\/$/, '');

export function checkClientContracts() {
// --- 1. Routes → DTO ---------------------------------------------------------

const routeDto = new Map(); // "POST /autopay" -> "CreateAutopayDto"

for (const file of walk(join(ROOT, 'services'), '.controller.ts')) {
  const src = parse(file);
  ts.forEachChild(src, (node) => {
    if (!ts.isClassDeclaration(node)) return;
    const prefix = decoratorArg(node, ['Controller']);
    if (prefix === null) return;

    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      for (const [verb, decorators] of [
        ['POST', ['Post']],
        ['PATCH', ['Patch']],
        ['PUT', ['Put']],
      ]) {
        const sub = decoratorArg(member, decorators);
        if (sub === null) continue;

        const bodyParam = member.parameters.find((p) => hasDecorator(p, 'Body'));
        if (!bodyParam?.type || !ts.isTypeReferenceNode(bodyParam.type)) continue;
        const dto = bodyParam.type.typeName.getText(src);

        routeDto.set(`${verb} ${normalise(`${prefix}/${sub}`)}`, dto);
      }
    }
  });
}

// --- 2. DTO → fields ---------------------------------------------------------

const dtoRaw = new Map(); // name -> { required:Set, optional:Set, extends:string|null }

/*
 * DTO names are matched across *all* services by class name, so two services
 * declaring the same name made the comparison silently use whichever file was
 * read last. P6.3 found it the hard way: the merchant service's `LinkDto`
 * replaced payments' in this map, and the gate reported the web's (correct)
 * payment-link body as wrong. Duplicates are now a finding in their own right.
 */
const dtoFiles = new Map(); // name -> [file, ...]

for (const file of walk(join(ROOT, 'services'), '.dto.ts')) {
  const src = parse(file);
  ts.forEachChild(src, (node) => {
    if (!ts.isClassDeclaration(node) || !node.name) return;
    const required = new Set();
    const optional = new Set();

    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member) || !member.name) continue;
      const name = member.name.getText(src);
      if (member.questionToken) optional.add(name);
      else required.add(name);
    }

    const base = node.heritageClauses
      ?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
      ?.types[0]?.expression.getText(src);

    dtoRaw.set(node.name.text, { required, optional, extends: base ?? null });
    dtoFiles.set(node.name.text, [...(dtoFiles.get(node.name.text) ?? []), file.replace(ROOT, '.')]);
  });
}

/** Flatten `extends`, so `CreateRuleDto` carries `SaveRuleDto`'s fields too. */
function dtoFields(name, seen = new Set()) {
  const entry = dtoRaw.get(name);
  if (!entry || seen.has(name)) return { required: new Set(), optional: new Set() };
  seen.add(name);
  const base = entry.extends ? dtoFields(entry.extends, seen) : { required: new Set(), optional: new Set() };
  return {
    required: new Set([...base.required, ...entry.required]),
    optional: new Set([...base.optional, ...entry.optional]),
  };
}

// --- 3. Client → fields sent -------------------------------------------------

const CLIENT_FILES = [
  join(ROOT, 'apps/web/src/lib/payments-ii.ts'),
  join(ROOT, 'apps/web/src/lib/payments.ts'),
  // M06: the hosted checkout's client, against the merchant service's DTOs.
  join(ROOT, 'apps/web/src/lib/checkout.ts'),
  // M06: the merchant portal's client (P6.10) — every portal route it writes to.
  join(ROOT, 'apps/web/src/lib/merchant-api.ts'),
  // M07 (P7.6): the agent portal, rewards, loans, statements and their console pages.
  join(ROOT, 'apps/web/src/lib/growth-api.ts'),
];

const calls = []; // { verb, path, fields:Set|null, spread:boolean, line }

for (const file of CLIENT_FILES) {
  let src;
  try {
    src = parse(file);
  } catch {
    continue;
  }

  /** Type-literal members of a named parameter, walking up enclosing functions. */
  function paramFields(node, ident) {
    for (let n = node; n; n = n.parent) {
      const params = ts.isFunctionLike(n) ? n.parameters : null;
      if (!params) continue;
      const p = params.find((x) => ts.isIdentifier(x.name) && x.name.text === ident);
      if (!p) continue;
      if (p.type && ts.isTypeLiteralNode(p.type)) {
        return new Set(p.type.members.filter((m) => m.name).map((m) => m.name.getText(src)));
      }
      return null; // typed by reference — cannot resolve here, so do not guess
    }
    return null;
  }

  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'api'
    ) {
      const verb = node.expression.name.text.toUpperCase();
      if (['POST', 'PATCH', 'PUT'].includes(verb)) {
        const [pathArg, bodyArg] = node.arguments;
        let path = null;
        if (pathArg && ts.isStringLiteral(pathArg)) path = pathArg.text;
        else if (pathArg && ts.isTemplateExpression(pathArg)) path = pathArg.getText(src).slice(1, -1);
        else if (pathArg && ts.isNoSubstitutionTemplateLiteral(pathArg)) path = pathArg.text;

        if (path !== null) {
          let fields = null;
          let spread = false;

          if (bodyArg && ts.isObjectLiteralExpression(bodyArg)) {
            fields = new Set();
            for (const p of bodyArg.properties) {
              if (ts.isSpreadAssignment(p)) {
                spread = true;
                continue;
              }
              if (p.name) fields.add(p.name.getText(src).replace(/^['"]|['"]$/g, ''));
            }
          } else if (bodyArg && ts.isIdentifier(bodyArg)) {
            fields = paramFields(node, bodyArg.text);
          }

          calls.push({
            verb,
            path: normalise(path),
            fields,
            spread,
            line: src.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            file,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
}

// --- 4. Compare --------------------------------------------------------------

const problems = [];

for (const [name, files] of dtoFiles) {
  if (files.length > 1) {
    problems.push(`DTO class name ${name} is declared ${files.length} times (${files.join(', ')}) — rename one; this gate matches DTOs by name`);
  }
}
let checked = 0;

for (const call of calls) {
  // The client's paths carry no `/api/v1` prefix and controllers carry no
  // leading service name, so a suffix match is the honest join.
  //
  // An exact match wins, then the *shortest* suffix match. "First suffix match
  // in file order" let `POST /merchants/:p/links` (M06) stand in for payments'
  // `POST /links`, and the gate reported a correct body as wrong.
  const candidates = [...routeDto.keys()].filter((k) => {
    const [verb, path] = k.split(' ');
    return verb === call.verb && (path === call.path || path.endsWith(call.path));
  });
  const key =
    candidates.find((k) => k.split(' ')[1] === call.path) ??
    candidates.sort((a, b) => a.length - b.length)[0];
  if (!key) continue; // internal routes and non-DTO bodies are not this gate's business

  const dtoName = routeDto.get(key);
  const { required, optional } = dtoFields(dtoName);
  if (required.size === 0 && optional.size === 0) continue;

  checked++;
  if (call.fields === null) continue; // body typed by reference — nothing to compare

  for (const sent of call.fields) {
    if (!required.has(sent) && !optional.has(sent)) {
      problems.push(
        `${call.verb} ${call.path} sends "${sent}", which ${dtoName} does not accept ` +
          `(${call.file.replace(ROOT, '.')}:${call.line})`,
      );
    }
  }

  if (!call.spread) {
    for (const need of required) {
      if (!call.fields.has(need)) {
        problems.push(
          `${call.verb} ${call.path} omits "${need}", which ${dtoName} requires ` +
            `(${call.file.replace(ROOT, '.')}:${call.line})`,
        );
      }
    }
  }
}

  return { routes: routeDto.size, calls: calls.length, checked, problems };
}

// --- CLI ---------------------------------------------------------------------

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { routes, calls: n, checked, problems } = checkClientContracts();
  console.log(`verify-client-contracts: ${routes} routes, ${n} client calls, ${checked} compared`);

  if (checked === 0) {
    // A gate that matches nothing passes for the wrong reason. This is the exact
    // failure the payments-service internal-routes spec had before it was
    // mutation-tested: it read the wrong lines and reported green.
    console.error('\nFAIL: no client call matched a route. The matcher is broken, not the code.');
    process.exit(1);
  }

  if (problems.length > 0) {
    console.error(`\n${problems.length} contract mismatch(es):\n`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error('\nThe client and the DTO disagree. The DTO is the contract.');
    process.exit(1);
  }

  console.log('All client request bodies match their service DTOs.');
}
