import 'reflect-metadata';
import { bootstrapService } from '@finfusion/platform';
import { AppModule } from './app.module.js';
import { loadEngagementEnv } from './config/env.js';

const env = loadEngagementEnv();

await bootstrapService(AppModule, {
  serviceName: 'engagement',
  port: env.ENGAGEMENT_SERVICE_PORT,
  openapi: {
    title: 'FinFusion — Agents & Engagement',
    description:
      'The agent cash network (onboarding, float, cash-in/out with a one-time code, commissions, ' +
      'super-agent networks, settlement), rewards (cashback, referrals, loyalty points, promo codes, ' +
      'missions), monthly statements and proof-of-funds letters, and nano-loans with a credit score.',
    version: '1.0.0',
  },
});

// eslint-disable-next-line no-console
console.log(`engagement listening on http://localhost:${env.ENGAGEMENT_SERVICE_PORT}`);
