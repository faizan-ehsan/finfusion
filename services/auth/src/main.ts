import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadAuthEnv } from './config/env.js';

const env = loadAuthEnv();

await bootstrapService(AppModule, {
  serviceName: 'auth',
  port: env.AUTH_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Auth Service',
    description: 'Authentication, sessions, and token management.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`auth-service listening on http://localhost:${env.AUTH_SERVICE_PORT}`);
