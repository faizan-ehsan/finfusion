#!/usr/bin/env node
/**
 * `make new-service name=<kebab-name> port=<port>` — scaffold a service (M00 §9).
 *
 * Copies the shape of `services/hello`, the reference service built on the
 * platform template (`@finfusion/platform`): `PlatformModule.forRoot` gives it
 * auth, the uniform error envelope, trace ids, metrics, health and readiness;
 * `bootstrapService` gives it OpenAPI 3.1 at `/api/docs`. What a new service gets
 * on day one is therefore everything doc 14 says every service must have, and
 * nothing it has to remember to add.
 *
 * It refuses to overwrite an existing directory, and it does not wire the
 * service into the gateway or compose — those are deliberate decisions (route
 * prefix, port, database schema) that belong in the commit that needs them.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name) {
  const flag = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (flag) return flag.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

const name = arg('name');
const port = Number(arg('port') ?? 0);
if (!name || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name) || !Number.isInteger(port) || port < 1024) {
  console.error('usage: new-service.mjs --name <kebab-case> --port <1024+>');
  process.exit(2);
}

const dir = join(ROOT, 'services', name);
if (existsSync(dir)) {
  console.error(`services/${name} already exists — refusing to overwrite it.`);
  process.exit(1);
}

const pascal = name.replace(/(^|-)([a-z0-9])/g, (_, __, c) => c.toUpperCase());
const envPort = `${name.toUpperCase().replace(/-/g, '_')}_SERVICE_PORT`;

const files = {
  'package.json': JSON.stringify(
    {
      name: `@finfusion/${name}-service`,
      version: '0.0.0',
      private: true,
      description: `FinFusion ${name} service.`,
      type: 'module',
      scripts: {
        build: 'tsc -p tsconfig.json',
        dev: 'tsx watch --conditions development src/main.ts',
        start: 'node dist/main.js',
        lint: 'eslint .',
        typecheck: 'tsc --noEmit',
        test: 'vitest run --coverage --passWithNoTests',
      },
      dependencies: {
        '@finfusion/config': 'workspace:*',
        '@finfusion/dto': 'workspace:*',
        '@finfusion/platform': 'workspace:*',
        '@nestjs/common': '^10.4.4',
        '@nestjs/core': '^10.4.4',
        '@nestjs/platform-express': '^10.4.4',
        '@nestjs/swagger': '^7.4.2',
        'class-validator': '^0.14.1',
        'reflect-metadata': '^0.2.2',
        rxjs: '^7.8.1',
      },
      devDependencies: {
        '@types/node': '^22.7.4',
        '@vitest/coverage-v8': '2.1.9',
        tsx: '^4.19.1',
        typescript: '^5.6.2',
        vitest: '^2.1.1',
      },
    },
    null,
    2,
  ) + '\n',
  'tsconfig.json':
    JSON.stringify(
      {
        extends: '../../tsconfig.base.json',
        compilerOptions: { rootDir: 'src', outDir: 'dist', noUncheckedIndexedAccess: false },
        include: ['src/**/*'],
      },
      null,
      2,
    ) + '\n',
  'vitest.config.ts': `import { defineConfig } from 'vitest/config';

// The repository-wide floor (doc 14): 80% lines, functions and statements, 70% branches.
export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts', 'src/**/__tests__/**'],
      thresholds: { lines: 80, functions: 80, statements: 80, branches: 70 },
    },
  },
});
`,
  'src/main.ts': `import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';

const port = Number(process.env.${envPort} ?? process.env.PORT ?? ${port});

await bootstrapService(AppModule, {
  serviceName: '${name}',
  port,
  openapi: {
    title: 'FinFusion — ${pascal} Service',
    description: 'TODO: what this service owns.',
    version: '1.0.0',
  },
});
`,
  'src/app.module.ts': `import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { ${pascal}Controller } from './${name}.controller.js';

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: '${name}',
      jwtPublicKeyBase64: process.env.JWT_PUBLIC_KEY,
    }),
  ],
  controllers: [${pascal}Controller],
})
export class AppModule {}
`,
  [`src/${name}.controller.ts`]: `import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { TraceContext } from '@finfusion/platform';

/** Replace with the service's resources. Authenticated by default (PlatformModule). */
@ApiTags('${name}')
@Controller('${name}')
export class ${pascal}Controller {
  @Get('whoami')
  @ApiOperation({ summary: 'Proves auth and trace propagation end to end' })
  whoami(): { service: string; traceId: string } {
    return { service: '${name}', traceId: TraceContext.traceId() };
  }
}
`,
  [`src/__tests__/${name}.controller.spec.ts`]: `import { describe, expect, it } from 'vitest';
import { ${pascal}Controller } from '../${name}.controller.js';

describe('${pascal}Controller', () => {
  it('names itself', () => {
    expect(new ${pascal}Controller().whoami().service).toBe('${name}');
  });
});
`,
  'README.md': `# ${name} service

Scaffolded by \`make new-service\` from the platform template (\`services/hello\`).

| | |
|---|---|
| Port | \`${port}\` (\`${envPort}\`) |
| OpenAPI | \`http://localhost:${port}/docs\` |
| Health | \`/health\`, \`/ready\`, \`/metrics\` (from \`PlatformModule\`) |

## Before the first real endpoint

1. Add the route prefix to \`services/api-gateway/src/routes.ts\`.
2. Give it a schema in \`infra/init\` and a Drizzle schema in \`src/db\` if it stores data.
3. Add its port to \`scripts/ports.mjs\` and a Grafana dashboard under \`infra/grafana\`.
4. Document what it owns here, and in \`docs/architecture/c4-context.md\`.
`,
};

for (const [rel, body] of Object.entries(files)) {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

console.log(`Created services/${name} (${Object.keys(files).length} files). Next: pnpm install`);
