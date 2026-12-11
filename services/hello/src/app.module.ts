import { Module } from '@nestjs/common';
import { PlatformModule } from '@finfusion/platform';
import { HelloController } from './hello.controller.js';

@Module({
  imports: [
    PlatformModule.forRoot({
      serviceName: 'hello',
      jwtPublicKeyBase64: process.env.JWT_PUBLIC_KEY,
    }),
  ],
  controllers: [HelloController],
})
export class AppModule {}
