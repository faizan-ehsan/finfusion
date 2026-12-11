import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PasswordService } from '../crypto/password.service.js';
import { TokenService } from '../tokens/token.service.js';
import { JwksController } from '../tokens/jwks.controller.js';
import { NotificationPort, DevNotificationAdapter, NotificationServiceAdapter } from '../notify/notification.port.js';
import { loadAuthEnv } from '../config/env.js';
import { OtpService } from '../otp/otp.service.js';
import { OtpController } from '../otp/otp.controller.js';
import { TotpService } from '../mfa/totp.service.js';
import { MfaController, StepUpController } from '../mfa/mfa.controller.js';
import { StepUpService } from '../mfa/step-up.service.js';
import { WebauthnService } from '../webauthn/webauthn.service.js';
import { ChallengeStore } from '../webauthn/challenge.store.js';
import { PasskeyController } from '../webauthn/passkey.controller.js';
import { DeviceService } from '../devices/device.service.js';
import { DeviceController } from '../devices/device.controller.js';
import { AuditService } from '../audit/audit.service.js';
import { RecoveryCodeService } from '../mfa/recovery.service.js';
import { AuthMaintenanceJob } from '../jobs/maintenance.job.js';

@Module({
  controllers: [
    AuthController,
    JwksController,
    OtpController,
    MfaController,
    StepUpController,
    PasskeyController,
    DeviceController,
  ],
  providers: [
    AuthService,
    CryptoService,
    PasswordService,
    TokenService,
    OtpService,
    TotpService,
    StepUpService,
    WebauthnService,
    ChallengeStore,
    DeviceService,
    AuditService,
    RecoveryCodeService,
    AuthMaintenanceJob,
    {
      provide: NotificationPort,
      useFactory: () =>
        loadAuthEnv().OTP_EMAIL_ENABLED ? new NotificationServiceAdapter() : new DevNotificationAdapter(),
    },
  ],
  exports: [AuthService, TokenService, CryptoService],
})
export class AuthModule {}
