import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadKycEnv } from './config/env.js';

const env = loadKycEnv();

await bootstrapService(AppModule, {
  serviceName: 'identity-kyc',
  port: env.KYC_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Identity & KYC Service',
    description: 'Tiered KYC/KYB verification, document intake, and review queue.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`identity-kyc listening on http://localhost:${env.KYC_SERVICE_PORT}`);
