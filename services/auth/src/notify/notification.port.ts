import { Injectable, Logger } from '@nestjs/common';
import { loadAuthEnv } from '../config/env.js';

export interface OtpMessage {
  destination: string;
  channel: 'email' | 'sms';
  code: string;
  purpose: string;
  antiPhishingCode?: string | null;
}

/**
 * Port for delivering auth messages (OTP, security alerts). This keeps auth
 * decoupled from delivery.
 */
export abstract class NotificationPort {
  abstract sendOtp(msg: OtpMessage): Promise<void>;
}

/**
 * Logs the code — the sandbox's way of reading it, which the verify scripts
 * and a demo rely on. Never used in production.
 */
@Injectable()
export class DevNotificationAdapter extends NotificationPort {
  private readonly logger = new Logger('OtpDelivery');

  async sendOtp(msg: OtpMessage): Promise<void> {
    this.logger.log(`[DEMO] OTP for ${msg.channel}:${msg.destination} (${msg.purpose}) = ${msg.code}`);
  }
}

/**
 * Logs the code as above **and** emails it through the notification service,
 * so it lands in MailHog (M01 §11 "MailHog shows OTP") with the account's
 * anti-phishing code in it (M01 §1 "anti-phishing code in emails"). Before the
 * Phase 0–7 audit the code was only ever logged, and the anti-phishing code,
 * though stored, was in no message at all.
 *
 * Best-effort: a notification service that is down must not stop a person
 * signing in, and the log line still carries the code.
 */
@Injectable()
export class NotificationServiceAdapter extends DevNotificationAdapter {
  private readonly env = loadAuthEnv();
  private readonly log = new Logger('OtpEmail');

  override async sendOtp(msg: OtpMessage): Promise<void> {
    await super.sendOtp(msg);
    if (msg.channel !== 'email') return; // SMS is simulated by the log line
    try {
      const res = await fetch(`${this.env.NOTIFICATION_SERVICE_URL}/api/v1/notifications/send-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
        body: JSON.stringify({
          email: msg.destination,
          templateKey: msg.antiPhishingCode ? 'security.otp_protected' : 'security.otp',
          vars: { code: msg.code, ...(msg.antiPhishingCode ? { antiPhishing: msg.antiPhishingCode } : {}) },
        }),
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) this.log.warn(`OTP email HTTP ${res.status}`);
    } catch (e) {
      this.log.warn(`OTP email not sent: ${(e as Error).message}`);
    }
  }
}
