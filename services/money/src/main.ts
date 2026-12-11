import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadMoneyEnv } from './config/env.js';

const env = loadMoneyEnv();

await bootstrapService(AppModule, {
  serviceName: 'money',
  port: env.MONEY_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Money Core Service',
    description: 'Double-entry ledger, assets, wallets, FX quotes & conversion, demo funding.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`money listening on http://localhost:${env.MONEY_SERVICE_PORT}`);
