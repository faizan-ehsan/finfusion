import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadNotifyEnv } from './config/env.js';

const env = loadNotifyEnv();

await bootstrapService(AppModule, {
  serviceName: 'notification',
  port: env.NOTIFICATION_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Notification Service',
    description: 'Email/SMS/push/in-app notifications with EN/UR templates and preferences.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`notification listening on http://localhost:${env.NOTIFICATION_SERVICE_PORT}`);
