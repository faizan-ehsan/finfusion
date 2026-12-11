import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadKycEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { KycModule } from './kyc/kyc.module.js';

const env = loadKycEnv();

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'identity-kyc',
      jwtPublicKeyBase64: env.JWT_PUBLIC_KEY,
    }),
    DbModule,
    KycModule,
  ],
})
export class AppModule {}
