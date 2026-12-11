import { Module } from '@nestjs/common';
import { KycController } from './kyc.controller.js';
import { AdminKycController } from './admin-kyc.controller.js';
import { TierInternalController } from './tier-internal.controller.js';
import { KybInternalController } from './kyb-internal.controller.js';
import { KycService } from './kyc.service.js';
import { EventPublisher } from '../events/event.publisher.js';
import { KycJobs } from './kyc.jobs.js';
import { PiiCipher } from '../crypto/pii.js';
import {
  OcrGateway,
  OcrSimAdapter,
  LivenessGateway,
  LivenessSimAdapter,
  SanctionsGateway,
  SanctionsSimAdapter,
  RiskGateway,
  RiskSimAdapter,
} from '../gateways/gateways.js';

@Module({
  // `internal/kyc/tier` before `admin/kyc`-style literals is not a concern —
  // they share no prefix. Listed last simply because it is not user-facing.
  controllers: [KycController, AdminKycController, TierInternalController, KybInternalController],
  providers: [
    KycService,
    KycJobs,
    PiiCipher,
    EventPublisher,
    { provide: OcrGateway, useClass: OcrSimAdapter },
    { provide: LivenessGateway, useClass: LivenessSimAdapter },
    { provide: SanctionsGateway, useClass: SanctionsSimAdapter },
    { provide: RiskGateway, useClass: RiskSimAdapter },
  ],
  exports: [KycService],
})
export class KycModule {}
