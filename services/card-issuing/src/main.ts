import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadCardEnv } from './config/env.js';

const env = loadCardEnv();

await bootstrapService(AppModule, {
  serviceName: 'card-issuing',
  port: env.CARD_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Card Issuing',
    description:
      'Virtual, disposable and physical cards: encrypted vault, controls and limits, the ' +
      'authorization lifecycle (auth → capture/void → refund → chargeback), a simulated card ' +
      'network and 3-D Secure.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`card-issuing listening on http://localhost:${env.CARD_SERVICE_PORT}`);
