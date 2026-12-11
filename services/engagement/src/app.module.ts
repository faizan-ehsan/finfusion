import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadEngagementEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { EngagementMetrics } from './metrics/engagement.metrics.js';
import { MoneyClient } from './clients/money.client.js';
import { KycClient } from './clients/kyc.client.js';
import { ProfileClient } from './clients/profile.client.js';
import { PaymentsClient } from './clients/payments.client.js';
import { NotifyClient } from './clients/notify.client.js';
import { S3Client } from './storage/s3.client.js';
import { SandboxClock } from './common/sandbox-clock.js';
import { IdempotencyService } from './common/idempotency.service.js';
import { EngagementOutboxRelay } from './events/outbox.relay.js';
import { AgentsService } from './agents/agents.service.js';
import { MobileMoneyGateway, SandboxMobileMoneyGateway } from './agents/mobile-money.gateway.js';
import { CashService } from './agents/cash.service.js';
import { AgentReportsService } from './agents/agent-reports.service.js';
import { AdminAgentsController, AgentsController } from './agents/agents.controller.js';
import { AgentsJob } from './jobs/agents.job.js';
import { RewardLedger } from './rewards/reward-ledger.js';
import { RewardsService } from './rewards/rewards.service.js';
import { ProgramsService } from './rewards/programs.service.js';
import { CampaignsService } from './rewards/campaigns.service.js';
import {
  AdminCampaignsController,
  AdminRewardsController,
  InternalRewardsController,
  MissionsController,
  PromoController,
  ReferralsController,
  RewardsController,
} from './rewards/rewards.controller.js';
import { RewardsJob } from './jobs/rewards.job.js';
import { StatementsService } from './statements/statements.service.js';
import { StatementsController } from './statements/statements.controller.js';
import { RulesCreditScorer } from './loans/credit-score.js';
import { LoansService } from './loans/loans.service.js';
import { AdminLoansController, LoansController } from './loans/loans.controller.js';
import { LoansJob } from './jobs/loans.job.js';
import { StatementsJob } from './jobs/statements.job.js';

/**
 * One service, four modules (ADR-019): agents, rewards, statements, loans.
 * They share this process and this schema, and talk to each other only through
 * their services' public methods.
 */
@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'engagement',
      jwtPublicKeyBase64: loadEngagementEnv().JWT_PUBLIC_KEY,
    }),
    DbModule,
  ],
  controllers: [
    AgentsController,
    AdminAgentsController,
    RewardsController,
    MissionsController,
    ReferralsController,
    PromoController,
    AdminCampaignsController,
    AdminRewardsController,
    InternalRewardsController,
    StatementsController,
    LoansController,
    AdminLoansController,
  ],
  providers: [
    EngagementMetrics,
    MoneyClient,
    KycClient,
    ProfileClient,
    PaymentsClient,
    NotifyClient,
    { provide: MobileMoneyGateway, useClass: SandboxMobileMoneyGateway },
    S3Client,
    SandboxClock,
    IdempotencyService,
    EngagementOutboxRelay,
    AgentsService,
    CashService,
    AgentReportsService,
    AgentsJob,
    RewardLedger,
    RewardsService,
    ProgramsService,
    CampaignsService,
    RewardsJob,
    StatementsService,
    RulesCreditScorer,
    LoansService,
    LoansJob,
    StatementsJob,
  ],
})
export class AppModule {}
