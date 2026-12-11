import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadCardEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { CardMetrics } from './metrics/card.metrics.js';
import { MoneyClient } from './clients/money.client.js';
import { VaultService } from './vault/vault.service.js';
import { LimitsService } from './controls/limits.service.js';
import { CardsService } from './cards/cards.service.js';
import { CardsController } from './cards/cards.controller.js';
import { AuthorizationsService } from './authorizations/authorizations.service.js';
import { NetworkController, ThreeDsController } from './network/network.controller.js';
import { IdempotencyService } from './network/idempotency.service.js';
import { CardJobs } from './jobs/card.jobs.js';
import { CardOutboxRelay } from './events/outbox.relay.js';
import { WalletTokensService } from './wallet/wallet-tokens.service.js';
import { WalletController } from './wallet/wallet.controller.js';
import {
  SimWalletProvisioningAdapter,
  WalletProvisioningGateway,
} from './wallet/wallet.gateway.js';
import { SimulatorEnabledGuard } from './network/simulator.guard.js';
import { AcquirerService } from './acquirer/acquirer.service.js';
import { AcquirerController } from './acquirer/acquirer.controller.js';

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'card-issuing',
      jwtPublicKeyBase64: loadCardEnv().JWT_PUBLIC_KEY,
    }),
    DbModule,
  ],
  controllers: [CardsController, WalletController, NetworkController, ThreeDsController, AcquirerController],
  providers: [
    CardMetrics,
    MoneyClient,
    VaultService,
    LimitsService,
    // The one line a real wallet provider changes — see `wallet.gateway.ts`.
    { provide: WalletProvisioningGateway, useClass: SimWalletProvisioningAdapter },
    WalletTokensService,
    CardsService,
    AuthorizationsService,
    SimulatorEnabledGuard,
    IdempotencyService,
    CardJobs,
    CardOutboxRelay,
    AcquirerService,
  ],
})
export class AppModule {}
