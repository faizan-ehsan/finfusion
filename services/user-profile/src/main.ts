import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadProfileEnv } from './config/env.js';

const env = loadProfileEnv();

await bootstrapService(AppModule, {
  serviceName: 'user-profile',
  port: env.PROFILE_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — User Profile Service',
    description: 'Profiles (personal/business), @tags, and contacts.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`user-profile listening on http://localhost:${env.PROFILE_SERVICE_PORT}`);
