import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { Controller, Get, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiBody, ApiOkResponse, ApiProperty, DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Validator } from '@seriousme/openapi-schema-validator';
import { toOpenApi31 } from '../openapi31.js';

/**
 * The Shared Context Block's "every service ships OpenAPI 3.1", held to the
 * official 3.1 schema rather than to a version string.
 *
 * The DTOs below use every construct the services do that 3.0 and 3.1 spell
 * differently — a nullable scalar, a nullable enum, a nullable nested object
 * (a `$ref`), an exclusive bound — and the generated document is converted and
 * validated exactly as `bootstrap.ts` serves it.
 */

class Card {
  @ApiProperty({ type: String }) last4!: string;
}

class Sample {
  @ApiProperty({ type: String, nullable: true, example: 'Ayesha' }) name!: string | null;
  @ApiProperty({ enum: ['wallet', 'card'], nullable: true }) method!: string | null;
  @ApiProperty({ type: () => Card, nullable: true, description: 'Only for a card payment' }) card!: Card | null;
  @ApiProperty({ type: Number, minimum: 0, exclusiveMinimum: true }) amount!: number;
  @ApiProperty({ type: Number, maximum: 100, exclusiveMaximum: false }) percent!: number;
}

@Controller('samples')
class SampleController {
  @Get()
  @ApiOkResponse({ type: Sample, isArray: true })
  list() {
    return [];
  }

  // No `@Body()` parameter: vitest compiles with esbuild, which emits no
  // `design:paramtypes`, and the swagger explorer reads them for every
  // parameter decorator. `@ApiBody` declares the same request body explicitly.
  @Post()
  @ApiBody({ type: Sample })
  @ApiOkResponse({ type: Sample })
  create() {
    return {};
  }
}

@Module({ controllers: [SampleController] })
class SampleModule {}

async function generated() {
  const app = await NestFactory.create(SampleModule, { logger: false });
  try {
    return SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('sample').setVersion('1.0.0').build());
  } finally {
    await app.close();
  }
}

describe('toOpenApi31', () => {
  it('turns a nullable scalar into a type array, and lets a nullable enum hold null', () => {
    const out = toOpenApi31({ openapi: '3.0.0', x: { type: 'string', nullable: true, enum: ['a', 'b'] } });
    expect(out.openapi).toBe('3.1.0');
    expect(out.x).toEqual({ type: ['string', 'null'], enum: ['a', 'b', null] });
  });

  it('wraps a nullable reference, keeping its description outside', () => {
    const out = toOpenApi31({ s: { allOf: [{ $ref: '#/components/schemas/Card' }], nullable: true, description: 'd' } });
    expect(out.s).toEqual({ description: 'd', anyOf: [{ allOf: [{ $ref: '#/components/schemas/Card' }] }, { type: 'null' }] });
  });

  it('turns boolean exclusive bounds into numbers, and drops a false one', () => {
    const out = toOpenApi31({ a: { type: 'number', minimum: 0, exclusiveMinimum: true }, b: { maximum: 5, exclusiveMaximum: false } });
    expect(out.a).toEqual({ type: 'number', exclusiveMinimum: 0 });
    expect(out.b).toEqual({ maximum: 5 });
  });

  it('leaves a property that is merely *named* nullable alone, and does not touch its input', () => {
    const input = { properties: { nullable: { type: 'boolean' } }, n: { type: 'string', nullable: false } };
    const out = toOpenApi31(input);
    expect(out.properties).toEqual({ nullable: { type: 'boolean' } });
    expect(out.n).toEqual({ type: 'string' });
    expect(input.n).toEqual({ type: 'string', nullable: false });
  });

  it('makes what @nestjs/swagger generates a valid OpenAPI 3.1 document', async () => {
    const doc = await generated();
    expect(doc.openapi).toBe('3.0.0');
    expect(JSON.stringify(doc)).toContain('"nullable":true');

    const converted = toOpenApi31(doc);
    expect(JSON.stringify(converted)).not.toContain('"nullable"');
    const validator = new Validator();
    const result = await validator.validate(converted as unknown as Parameters<Validator['validate']>[0]);
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
    expect(validator.version).toBe('3.1');
  });
});
