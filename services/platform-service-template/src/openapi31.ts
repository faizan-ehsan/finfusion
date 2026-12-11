/**
 * OpenAPI 3.1, as the Shared Context Block requires ("every service ships
 * OpenAPI 3.1") and doc 12 §1 assumes ("the gateway aggregates all service
 * OpenAPI 3.1 specs").
 *
 * `@nestjs/swagger` generates 3.0.0. Changing only the version string would
 * publish a document that claims 3.1 and does not validate as one, which is why
 * this was left open in P5.10. 3.1 adopts JSON Schema 2020-12, and two 3.0
 * constructs the generator emits are not valid there:
 *
 *  - **`nullable: true`** does not exist in 3.1. A nullable `type: 'string'`
 *    becomes `type: ['string', 'null']` (and `null` joins its `enum`, or the
 *    enum would refuse the null the type allows); a nullable `$ref` or
 *    composition becomes `anyOf: [<schema>, { type: 'null' }]`, because a type
 *    array cannot be attached to a reference.
 *  - **`exclusiveMinimum: true` + `minimum: n`** is a boolean modifier in 3.0
 *    and a number in 2020-12: it becomes `exclusiveMinimum: n` (same for the
 *    maximum). A `false` modifier is simply dropped.
 *
 * Everything else the generator produces is valid 3.1 as it stands — `format:
 * binary` uploads, `example` on a schema (deprecated in 3.1, still valid) and on
 * parameters and media types — so it is left alone rather than rewritten for
 * taste. The result is checked against the official 3.1 schema by
 * `scripts/verify-openapi.mjs`, live, for every service.
 *
 * Pure: the input is not modified.
 */
export function toOpenApi31<T extends object>(document: T): T & { openapi: '3.1.0' } {
  const converted = convert(document) as T & { openapi: string };
  converted.openapi = '3.1.0';
  return converted as T & { openapi: '3.1.0' };
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function convert(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(convert);
  if (node === null || typeof node !== 'object') return node;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) out[key] = convert(value);

  // Boolean exclusive bounds (3.0) → numeric ones (2020-12).
  for (const [flag, bound] of [
    ['exclusiveMinimum', 'minimum'],
    ['exclusiveMaximum', 'maximum'],
  ] as const) {
    if (out[flag] === true && typeof out[bound] === 'number') {
      out[flag] = out[bound];
      delete out[bound];
    } else if (typeof out[flag] === 'boolean') {
      delete out[flag];
    }
  }

  if (!('nullable' in out) || typeof out.nullable !== 'boolean') return out;
  const nullable = out.nullable;
  delete out.nullable;
  if (!nullable) return out;

  if (typeof out.type === 'string') {
    out.type = [out.type, 'null'];
    if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...(out.enum as Json[]), null];
    return out;
  }
  if (Array.isArray(out.type)) {
    if (!out.type.includes('null')) out.type = [...(out.type as string[]), 'null'];
    return out;
  }
  // A reference or a composition: the null is an alternative, not a type.
  const { description, title, ...schema } = out;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    anyOf: [schema, { type: 'null' }],
  };
}
