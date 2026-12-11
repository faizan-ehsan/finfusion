import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadAuthEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { AuthModule } from './auth/auth.module.js';

const env = loadAuthEnv();

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'auth',
      jwtPublicKeyBase64: env.JWT_PUBLIC_KEY,
    }),
    DbModule,
    AuthModule,
  ],
})
export class AppModule {}
