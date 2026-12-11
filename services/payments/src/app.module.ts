import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadPaymentsEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { PaymentsMetrics } from './metrics/payments.metrics.js';
import { MoneyClient } from './clients/money.client.js';
import { ProfileClient } from './clients/profile.client.js';
import { RiskService } from './policy/risk.service.js';
import { FraudScorer, NoopFraudScorer } from './policy/fraud.js';
import { P2pService } from './p2p/p2p.service.js';
import { P2pController } from './p2p/p2p.controller.js';
import { RequestsService } from './requests/requests.service.js';
import { RequestsController } from './requests/requests.controller.js';
import { DirectoryService } from './directory/directory.service.js';
import { DirectoryController } from './directory/directory.controller.js';
import { BankRailGateway } from './bankrail/rail.gateway.js';
import { TransfersService } from './transfers/transfers.service.js';
import { TransfersController } from './transfers/transfers.controller.js';
import { RailInternalController } from './transfers/rail-internal.controller.js';
import { RailJobs } from './transfers/rail.jobs.js';
import { LinksService } from './links/links.service.js';
import {
  LinkPaymentController,
  LinksController,
  PublicLinksController,
} from './links/links.controller.js';
import { SchedulesService } from './schedules/schedules.service.js';
import { SchedulesController } from './schedules/schedules.controller.js';
import { SchedulerInternalController } from './schedules/scheduler-internal.controller.js';
import { SchedulerJobs } from './schedules/scheduler.jobs.js';
import { S3Client } from './storage/s3.client.js';
import { ActivityService } from './activity/activity.service.js';
import {
  ActivityController,
  ReceiptsInternalController,
} from './activity/activity.controller.js';
import { BillerGateway } from './bills/biller.gateway.js';
import { BillsService } from './bills/bills.service.js';
import { BillsController } from './bills/bills.controller.js';
import { AutopayService } from './autopay/autopay.service.js';
import { AutopayController } from './autopay/autopay.controller.js';
import { AutopayInternalController } from './autopay/autopay-internal.controller.js';
import { AutopayJobs } from './autopay/autopay.jobs.js';
import { KycClient } from './clients/kyc.client.js';
import { OperatorGateway } from './topups/operator.gateway.js';
import { TopupsService } from './topups/topups.service.js';
import { DonationsService } from './donations/donations.service.js';
import { VouchersService } from './vouchers/vouchers.service.js';
import { VouchersJobs } from './vouchers/vouchers.jobs.js';
import { VouchersInternalController } from './vouchers/vouchers-internal.controller.js';
import {
  DonationsController,
  TopupsController,
  VouchersController,
} from './topups/topups.controller.js';
import { RemittanceGateway } from './remittance/remittance.gateway.js';
import { RemittanceService } from './remittance/remittance.service.js';
import { RemittanceJobs } from './remittance/remittance.jobs.js';
import {
  RemittanceController,
  RemittanceInternalController,
} from './remittance/remittance.controller.js';
import { SavingsService } from './savings/savings.service.js';
import { SavingsJobs } from './savings/savings.jobs.js';
import {
  SavingsController,
  SavingsInternalController,
} from './savings/savings.controller.js';
import { PayoutsService } from './payouts/payouts.service.js';
import { PayoutsJobs } from './payouts/payouts.jobs.js';
import {
  PayoutsController,
  PayoutsInternalController,
} from './payouts/payouts.controller.js';
import { ReceiptsService } from './receipts/receipts.service.js';
import { ReceiptJobs } from './receipts/receipts.jobs.js';
import { OutboxRelay } from './events/outbox.relay.js';
import { EngagementForwarder } from './events/engagement.forwarder.js';
import { OutboxInternalController } from './events/outbox-internal.controller.js';
import { InsightsService } from './insights/insights.service.js';
import {
  InsightsController,
  InsightsInternalController,
} from './insights/insights.controller.js';

const env = loadPaymentsEnv();

import { MerchantPaymentsService } from './merchant/merchant-payments.service.js';
import { AgentCashService } from './agent-cash/agent-cash.service.js';
import { AgentCashInternalController } from './agent-cash/agent-cash-internal.controller.js';
import {
  ActivityInternalController,
  MerchantPaymentsInternalController,
  MerchantWithdrawalsInternalController,
} from './merchant/merchant-internal.controller.js';

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'payments',
      jwtPublicKeyBase64: env.JWT_PUBLIC_KEY,
    }),
    DbModule,
  ],
  // Order matters: `/payments/recents` and `/payments/requests` must be matched
  // before `/payments/:id`, or Nest will treat "recents" as a payment id.
  controllers: [
    // M06: the merchant service's route into customer limits and the feed, and
    // card-issuing's activity sink. Internal paths, listed first like the rest.
    MerchantPaymentsInternalController,
    MerchantWithdrawalsInternalController,
    AgentCashInternalController,
    ActivityInternalController,
    DirectoryController,
    RequestsController,
    P2pController,
    // `/transfers/bank/...` before `/transfers/:id`, for the same reason.
    RailInternalController,
    TransfersController,
    // `/links/t/:token` before `/links/:id`, so a token is never read as an id.
    PublicLinksController,
    LinkPaymentController,
    LinksController,
    SchedulerInternalController,
    SchedulesController,
    ReceiptsInternalController,
    ActivityController,
    // `/bills/fetch`, `/bills/history` and `/bills/saved` are all literals, and
    // there is no `/bills/:id` GET, so nothing here can shadow anything else.
    BillsController,
    // `/internal/autopay/...` before `/autopay/:id`, for the same reason the
    // rail and scheduler internals come before theirs: an internal path must
    // never be matched as an id.
    AutopayInternalController,
    // `/autopay/:id/runs` and `/autopay/:id` are distinguished by depth, so
    // nothing here can shadow anything else.
    AutopayController,
    // `/topups/operators|bundles|detect|history|numbers` are all literals and
    // there is no `/topups/:id`, so nothing here can shadow anything else.
    TopupsController,
    DonationsController,
    // `/internal/vouchers/expire` before `/vouchers/:anything`, so an internal
    // path is never matched as a user-facing one.
    VouchersInternalController,
    VouchersController,
    // `/internal/remit/...` before `/remit/:id`, and within the user-facing
    // controller `/remit/corridors` and `/remit/history` are declared before
    // `/remit/:id` — both for the same reason as the rail and scheduler above.
    RemittanceInternalController,
    RemittanceController,
    // `/internal/payouts/run` before `/payouts/batches/...`, same reason as
    // every other internal controller above.
    PayoutsInternalController,
    PayoutsController,
    // `/internal/savings/...` before `/savings/pockets/:id`, and within the
    // user-facing controller `projection`, `pockets`, `deposits` and `rules`
    // are all declared before any `:id` route.
    SavingsInternalController,
    SavingsController,
    // Same ordering rule: `/internal/insights/...` ahead of the user-facing
    // controller, and within it `categories`, `spend`, `cashflow`, `budgets`
    // and `transactions` are all literals declared before any `:id`.
    InsightsInternalController,
    InsightsController,
    // The relay is a worker like the rest, and every other one here has a route
    // that forces a pass. Its absence made the savings live walk flaky, because
    // a round-up is something the relay does and nothing could make it hurry.
    OutboxInternalController,
  ],
  providers: [
    PaymentsMetrics,
    MoneyClient,
    ProfileClient,
    // M03 §6's seam. M12 swaps this one line for a real model; nothing in the
    // send path changes.
    { provide: FraudScorer, useClass: NoopFraudScorer },
    RiskService,
    MerchantPaymentsService,
    AgentCashService,
    P2pService,
    RequestsService,
    DirectoryService,
    BankRailGateway,
    TransfersService,
    RailJobs,
    LinksService,
    SchedulesService,
    SchedulerJobs,
    S3Client,
    ActivityService,
    ReceiptsService,
    ReceiptJobs,
    BillerGateway,
    BillsService,
    KycClient,
    AutopayService,
    AutopayJobs,
    OperatorGateway,
    TopupsService,
    DonationsService,
    VouchersService,
    VouchersJobs,
    RemittanceGateway,
    RemittanceService,
    RemittanceJobs,
    PayoutsService,
    PayoutsJobs,
    SavingsService,
    SavingsJobs,
    InsightsService,
    OutboxRelay,
    EngagementForwarder,
  ],
})
export class AppModule {}
