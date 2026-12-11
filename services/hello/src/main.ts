import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';

const port = Number(process.env.HELLO_SERVICE_PORT ?? process.env.PORT ?? 3001);

await bootstrapService(AppModule, {
  serviceName: 'hello',
  port,
  openapi: {
    title: 'FinFusion — Hello Service',
    description: 'Reference service proving the platform template.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`hello-service listening on http://localhost:${port}`);
