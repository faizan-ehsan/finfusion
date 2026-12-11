import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadMoneyEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { LedgerService } from './ledger/ledger.service.js';
import { InvariantService } from './ledger/invariant.service.js';
import { MoneyMetrics } from './ledger/money.metrics.js';
import { LedgerController } from './ledger/ledger.controller.js';
import { LedgerHealthController } from './ledger/ledger-health.controller.js';
import { LedgerEventsService } from './ledger/ledger-events.service.js';
import { LedgerEventsController } from './ledger/ledger-events.controller.js';
import { LedgerInternalController } from './ledger/ledger-internal.controller.js';
import { AssetsService } from './assets/assets.service.js';
import { AssetsController, AssetsInternalController } from './assets/assets.controller.js';
import { WalletService } from './wallets/wallet.service.js';
import { WalletController } from './wallets/wallet.controller.js';
import { FxService } from './fx/fx.service.js';
import { FxCache } from './fx/fx.cache.js';
import { FxJobsService } from './fx/fx.jobs.js';
import { FxController } from './fx/fx.controller.js';
import { FxInternalController } from './fx/fx-internal.controller.js';
import { FundingService } from './funding/funding.service.js';
import { FundingController } from './funding/funding.controller.js';
import { OutboxRelay } from './events/outbox.relay.js';

const env = loadMoneyEnv();

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'money',
      jwtPublicKeyBase64: env.JWT_PUBLIC_KEY,
    }),
    DbModule,
  ],
  controllers: [
    LedgerController,
    LedgerHealthController,
    LedgerEventsController,
    LedgerInternalController,
    AssetsController,
    AssetsInternalController,
    WalletController,
    FxController,
    FxInternalController,
    FundingController,
  ],
  providers: [
    MoneyMetrics,
    LedgerService,
    LedgerEventsService,
    InvariantService,
    AssetsService,
    WalletService,
    FxCache,
    FxService,
    FxJobsService,
    FundingService,
    OutboxRelay,
  ],
})
export class AppModule {}
