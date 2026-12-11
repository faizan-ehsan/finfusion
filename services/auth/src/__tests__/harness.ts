import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, runMigrations } from '@finfusion/persistence';
import { schema } from '../db/schema.js';
import type { AuthDb } from '../db/db.module.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PasswordService } from '../crypto/password.service.js';
import { TokenService } from '../tokens/token.service.js';
import { OtpService } from '../otp/otp.service.js';
import { NotificationPort, type OtpMessage } from '../notify/notification.port.js';
import { AuditService } from '../audit/audit.service.js';
import { RecoveryCodeService } from '../mfa/recovery.service.js';
import { TotpService } from '../mfa/totp.service.js';
import { AuthService } from '../auth/auth.service.js';
import { StepUpService } from '../mfa/step-up.service.js';
import { DeviceService } from '../devices/device.service.js';
import { ChallengeStore } from '../webauthn/challenge.store.js';
import { WebauthnService } from '../webauthn/webauthn.service.js';
import { AuthMaintenanceJob } from '../jobs/maintenance.job.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

/** This suite's own database — never the stack's, whose running service would race the tests. */
export const TEST_DATABASE = 'finfusion_auth_test';

export async function testDatabaseUrl(name = TEST_DATABASE): Promise<string> {
  const base = new URL(process.env.DATABASE_URL ?? 'postgres://finfusion:finfusion@localhost:5433/finfusion');
  const admin = new URL(base.toString());
  admin.pathname = '/postgres';
  const handle = createDatabase({}, { url: admin.toString(), max: 1 });
  try {
    const found = await handle.client`SELECT 1 FROM pg_database WHERE datname = ${name}`;
    if (found.length === 0) {
      try {
        await handle.client.unsafe(`CREATE DATABASE "${name}"`);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code !== '42P04' && code !== '23505') throw e;
      }
    }
  } finally {
    await handle.client.end({ timeout: 5 });
  }
  base.pathname = `/${name}`;
  return base.toString();
}

/** Captures what would have been delivered, so a test can read the code a person would. */
export class CapturingPort extends NotificationPort {
  readonly sent: OtpMessage[] = [];
  async sendOtp(msg: OtpMessage): Promise<void> {
    this.sent.push(msg);
  }
  last(destination: string): OtpMessage | undefined {
    return [...this.sent].reverse().find((m) => m.destination === destination);
  }
}

export interface AuthHarness {
  handle: AuthDb;
  crypto: CryptoService;
  passwords: PasswordService;
  tokens: TokenService;
  port: CapturingPort;
  otp: OtpService;
  audit: AuditService;
  recovery: RecoveryCodeService;
  totp: TotpService;
  auth: AuthService;
  stepUp: StepUpService;
  devices: DeviceService;
  challenges: ChallengeStore;
  webauthn: WebauthnService;
  job: AuthMaintenanceJob;
  close(): Promise<void>;
}

/** Wires the services by hand over the suite's database — the module graph without Nest. */
export async function authHarness(): Promise<AuthHarness> {
  const url = await testDatabaseUrl();
  const handle = createDatabase(schema, { url, schema: 'identity' });
  await runMigrations(handle.client, 'identity', migrationsDir);
  // Every run starts from the environment key, whatever an earlier run rotated to.
  await handle.client.unsafe('DELETE FROM identity.signing_keys');

  const crypto = new CryptoService();
  const passwords = new PasswordService();
  const tokens = new TokenService(handle, crypto);
  await tokens.onModuleInit();
  const port = new CapturingPort();
  const otp = new OtpService(handle, crypto, port);
  const audit = new AuditService(handle);
  const recovery = new RecoveryCodeService(handle, crypto);
  const totp = new TotpService(handle, crypto, recovery, audit);
  const auth = new AuthService(handle, crypto, passwords, tokens, otp, totp, recovery, audit);
  const stepUp = new StepUpService(handle, totp, passwords, tokens, recovery, audit);
  const devices = new DeviceService(handle, audit);
  const challenges = new ChallengeStore();
  const webauthn = new WebauthnService(handle, challenges, audit);
  const job = new AuthMaintenanceJob(handle, tokens, audit);
  return {
    handle,
    crypto,
    passwords,
    tokens,
    port,
    otp,
    audit,
    recovery,
    totp,
    auth,
    stepUp,
    devices,
    challenges,
    webauthn,
    job,
    close: () => handle.close(),
  };
}

let n = 0;
/** A fresh, unique address per call. */
export function email(tag = 'u'): string {
  n += 1;
  return `${tag}-${Date.now().toString(36)}-${n}-${Math.random().toString(36).slice(2, 6)}@test.finfusion.local`;
}

export const PASSWORD = 'Correct-Horse-9';
