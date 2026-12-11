import { Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { loadNotifyEnv } from '../config/env.js';

export interface OutboundMessage {
  destination: string;
  title: string;
  body: string;
}

/** Email via SMTP (MailHog locally; real provider in production). */
@Injectable()
export class EmailChannel {
  private readonly logger = new Logger('EmailChannel');
  private readonly env = loadNotifyEnv();
  private transporter: Transporter | null = null;

  private get tx(): Transporter {
    this.transporter ??= nodemailer.createTransport({
      host: this.env.SMTP_HOST,
      port: this.env.SMTP_PORT,
      secure: false,
      tls: { rejectUnauthorized: false },
      // Fail in seconds, not in the OS's connect timeout: callers (the outbox
      // relays) give a request five seconds, and an email still being attempted
      // after the caller gave up is an email sent twice when it retries.
      connectionTimeout: 3_000,
      greetingTimeout: 3_000,
      socketTimeout: 4_000,
    });
    return this.transporter;
  }

  async send(msg: OutboundMessage): Promise<void> {
    await this.tx.sendMail({
      from: this.env.MAIL_FROM,
      to: msg.destination,
      subject: msg.title,
      text: msg.body,
    });
    this.logger.log(`email → ${msg.destination}`);
  }
}

/** SMS — simulated (logs to console; captured like a provider dashboard). */
@Injectable()
export class SmsChannel {
  private readonly logger = new Logger('SmsChannel');
  async send(msg: OutboundMessage): Promise<void> {
    this.logger.log(`[SMS-SIM] ${msg.destination}: ${msg.title} — ${msg.body}`);
  }
}

/** Push — simulated (real FCM/APNs adapter added in M14). */
@Injectable()
export class PushChannel {
  private readonly logger = new Logger('PushChannel');
  async send(tokens: string[], msg: OutboundMessage): Promise<void> {
    this.logger.log(`[PUSH-SIM] ${tokens.length} device(s): ${msg.title}`);
  }
}
