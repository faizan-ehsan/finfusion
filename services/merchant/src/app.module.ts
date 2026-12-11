import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadMerchantEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { MerchantMetrics } from './metrics/merchant.metrics.js';
import { MerchantAccess } from './access/merchant-access.service.js';
import { MoneyClient } from './clients/money.client.js';
import { KycClient } from './clients/kyc.client.js';
import { ProfileClient } from './clients/profile.client.js';
import { MerchantsService } from './merchants/merchants.service.js';
import { MerchantsController } from './merchants/merchants.controller.js';
import { TeamService } from './team/team.service.js';
import { MyInvitesController, TeamController } from './team/team.controller.js';
import { MerchantOutboxRelay } from './events/outbox.relay.js';
import { EngagementForwarder } from './events/engagement.forwarder.js';
import { KybSyncJob } from './jobs/kyb-sync.job.js';
import { ApiKeysService } from './api-keys/api-keys.service.js';
import { ApiKeysController, MerchantApiAccountController } from './api-keys/api-keys.controller.js';
import { ApiKeyGuard } from './api-keys/api-key.guard.js';
import { PaymentsClient } from './clients/payments.client.js';
import { CardClient } from './clients/card.client.js';
import { SandboxClock } from './acquiring/sandbox-clock.js';
import { CustomersService } from './acquiring/customers.service.js';
import { CheckoutSettingsService } from './acquiring/settings.service.js';
import { CheckoutSessionsService } from './acquiring/sessions.service.js';
import { AcquiringService } from './acquiring/acquiring.service.js';
import { RefundsService } from './acquiring/refunds.service.js';
import { OrdersService } from './acquiring/orders.service.js';
import { LinksService } from './acquiring/links.service.js';
import { CheckoutPageService } from './acquiring/checkout-page.service.js';
import { PaymentQueriesService } from './acquiring/payment-queries.service.js';
import { ApiIdempotencyService } from './acquiring/idempotency.service.js';
import { CheckoutController } from './acquiring/checkout.controller.js';
import { AcquiringApiController } from './acquiring/acquiring-api.controller.js';
import { AcquiringPortalController } from './acquiring/acquiring-portal.controller.js';
import { AcquiringJob } from './jobs/acquiring.job.js';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher.js';
import { WebhooksService } from './webhooks/webhooks.service.js';
import { WebhooksController } from './webhooks/webhooks.controller.js';
import { WebhooksJob } from './jobs/webhooks.job.js';
import { InvoicesService } from './invoicing/invoices.service.js';
import { InvoicesController } from './invoicing/invoices.controller.js';
import { InvoicesApiController } from './invoicing/invoices-api.controller.js';
import { InvoicePublicController } from './invoicing/invoice-public.controller.js';
import { InvoicingJob } from './jobs/invoicing.job.js';
import { SubscriptionsService } from './subscriptions/subscriptions.service.js';
import { SubscriptionsController } from './subscriptions/subscriptions.controller.js';
import { SubscriptionsApiController } from './subscriptions/subscriptions-api.controller.js';
import { SubscriptionPublicController } from './subscriptions/subscription-public.controller.js';
import { SubscriptionsJob } from './jobs/subscriptions.job.js';
import { SettlementService } from './settlement/settlement.service.js';
import { WithdrawalsService } from './settlement/withdrawals.service.js';
import { StatementsService } from './settlement/statements.service.js';
import { SettlementsController } from './settlement/settlement.controller.js';
import { SettlementsApiController } from './settlement/settlement-api.controller.js';
import { SettlementJob } from './jobs/settlement.job.js';
import { S3Client } from './storage/s3.client.js';
import { DisputesService } from './disputes/disputes.service.js';
import {
  AdminDisputesController,
  CustomerDisputesController,
  DisputesApiController,
  DisputesInternalController,
  DisputesPortalController,
} from './disputes/disputes.controller.js';
import { DisputesJob } from './jobs/disputes.job.js';

/**
 * One service, six bounded modules (ADR-015). The modules share this process
 * and this schema, and talk to each other only through their services' public
 * methods — the rule that keeps a later split a deployment decision rather than
 * a data migration.
 */
@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'merchant',
      jwtPublicKeyBase64: loadMerchantEnv().JWT_PUBLIC_KEY,
    }),
    DbModule,
  ],
  controllers: [
    MerchantsController,
    TeamController,
    MyInvitesController,
    ApiKeysController,
    MerchantApiAccountController,
    AcquiringApiController,
    AcquiringPortalController,
    CheckoutController,
    WebhooksController,
    InvoicesController,
    InvoicesApiController,
    InvoicePublicController,
    SubscriptionsController,
    SubscriptionsApiController,
    SubscriptionPublicController,
    SettlementsController,
    SettlementsApiController,
    DisputesPortalController,
    CustomerDisputesController,
    AdminDisputesController,
    DisputesInternalController,
    DisputesApiController,
  ],
  providers: [
    MerchantMetrics,
    MerchantAccess,
    MoneyClient,
    KycClient,
    ProfileClient,
    MerchantsService,
    TeamService,
    ApiKeysService,
    ApiKeyGuard,
    MerchantOutboxRelay,
    EngagementForwarder,
    KybSyncJob,
    PaymentsClient,
    CardClient,
    SandboxClock,
    CustomersService,
    CheckoutSettingsService,
    CheckoutSessionsService,
    AcquiringService,
    RefundsService,
    OrdersService,
    LinksService,
    CheckoutPageService,
    PaymentQueriesService,
    ApiIdempotencyService,
    AcquiringJob,
    WebhookDispatcher,
    WebhooksService,
    WebhooksJob,
    InvoicesService,
    InvoicingJob,
    SubscriptionsService,
    SubscriptionsJob,
    SettlementService,
    WithdrawalsService,
    StatementsService,
    SettlementJob,
    S3Client,
    DisputesService,
    DisputesJob,
  ],
})
export class AppModule {}
