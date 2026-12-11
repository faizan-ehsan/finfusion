import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadMerchantEnv } from './config/env.js';

const env = loadMerchantEnv();

await bootstrapService(AppModule, {
  serviceName: 'merchant',
  port: env.MERCHANT_SERVICE_PORT,
  // The server API verifies an HMAC over the exact body bytes (P6.2).
  rawBody: true,
  openapi: {
    title: 'FinFusion — Merchant Suite',
    description:
      'Accept payments as a business: onboarding and KYB, team roles, API keys with HMAC request ' +
      'signing, hosted checkout, refunds, signed webhooks, invoicing, subscriptions with dunning, ' +
      'T+2 settlement with a rolling reserve, and a disputes resolution center.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`merchant listening on http://localhost:${env.MERCHANT_SERVICE_PORT}`);
