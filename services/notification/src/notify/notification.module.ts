import { Module } from '@nestjs/common';
import { NotificationController } from './notification.controller.js';
import { NotificationService } from './notification.service.js';
import { NotificationGateway } from '../gateway/notification.gateway.js';
import { EmailChannel, SmsChannel, PushChannel } from '../channels/channels.js';
import { DigestJob } from './digest.job.js';

@Module({
  controllers: [NotificationController],
  providers: [
    NotificationService,
    DigestJob,
    NotificationGateway,
    EmailChannel,
    SmsChannel,
    PushChannel,
  ],
  exports: [NotificationService],
})
export class NotificationModule {}
