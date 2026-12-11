import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadProfileEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { ProfileModule } from './profile/profile.module.js';

const env = loadProfileEnv();

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'user-profile',
      jwtPublicKeyBase64: env.JWT_PUBLIC_KEY,
    }),
    DbModule,
    ProfileModule,
  ],
})
export class AppModule {}
