import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadPaymentsEnv } from './config/env.js';

const env = loadPaymentsEnv();

await bootstrapService(AppModule, {
  serviceName: 'payments',
  port: env.PAYMENTS_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Payments Service',
    description:
      'P2P sends, requests and splits, payment links, bank rails and scheduled payments. ' +
      'Every movement is posted through the money service ledger; this service owns policy, ' +
      'not balances.',
    version: '1.0.0',
  },
});
