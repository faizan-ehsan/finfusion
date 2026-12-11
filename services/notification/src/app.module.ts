import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { loadNotifyEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { NotificationModule } from './notify/notification.module.js';

const env = loadNotifyEnv();

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'notification',
      jwtPublicKeyBase64: env.JWT_PUBLIC_KEY,
    }),
    DbModule,
    NotificationModule,
  ],
})
export class AppModule {}
