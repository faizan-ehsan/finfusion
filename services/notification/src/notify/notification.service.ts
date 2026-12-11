import { Injectable, Inject, Logger, NotFoundException } from '@nestjs/common';
import { and, count, desc, eq, gt } from 'drizzle-orm';
import { DB, type NotifyDb } from '../db/db.module.js';
import { notifications, deliveries, preferences, pushTokens, userSettings } from '../db/schema.js';
import { ALWAYS_DELIVER, fromHhmm, isQuiet, localClock, safeTimeZone, toHhmm } from './quiet-hours.js';

/** What the settings screens read and write: times as `HH:MM`, in the person's time zone. */
export function toSettingsView(s: {
  quietEnabled: boolean;
  quietStart: number;
  quietEnd: number;
  timeZone: string;
  digestEnabled: boolean;
  digestHour: number;
  lastDigestAt: Date | null;
}) {
  return {
    quietHours: { enabled: s.quietEnabled, start: toHhmm(s.quietStart), end: toHhmm(s.quietEnd) },
    timeZone: s.timeZone,
    digest: { enabled: s.digestEnabled, hour: s.digestHour, lastSentAt: s.lastDigestAt?.toISOString() ?? null },
  };
}
import { render } from '../templates/templates.js';
import { EmailChannel, SmsChannel, PushChannel } from '../channels/channels.js';
import { NotificationGateway } from '../gateway/notification.gateway.js';

export interface SendInput {
  userId: string;
  templateKey: string;
  vars?: Record<string, string>;
  locale?: 'en' | 'ur';
  email?: string;
  phone?: string;
}

@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(
    @Inject(DB) private readonly handle: NotifyDb,
    private readonly emailCh: EmailChannel,
    private readonly smsCh: SmsChannel,
    private readonly pushCh: PushChannel,
    private readonly gateway: NotificationGateway,
  ) {}

  private get db() {
    return this.handle.db;
  }

  /** Render a template and fan out across channels per the user's preferences. */
  async send(input: SendInput, now = new Date()): Promise<{ notificationId: string; held?: Array<'sms' | 'push'> }> {
    const rendered = render(input.templateKey, input.locale ?? 'en', input.vars ?? {});
    const prefs = await this.prefsFor(input.userId, rendered.category);
    // Quiet hours hold back what buzzes — push and SMS — never the inbox, and
    // never a security notice (Phase 0–7 audit, mobile #94).
    const quiet = !ALWAYS_DELIVER.has(rendered.category) && isQuiet(await this.settingsRow(input.userId), now);
    const held: Array<'sms' | 'push'> = [];
    if (quiet && prefs.sms && input.phone) held.push('sms');
    if (quiet && prefs.push) held.push('push');
    if (quiet) {
      prefs.sms = false;
      prefs.push = false;
    }

    // In-app is always stored; toggled only for real-time push.
    const [inApp] = await this.db
      .insert(notifications)
      .values({
        userId: input.userId,
        category: rendered.category,
        title: rendered.title,
        body: rendered.body,
        data: input.vars ?? {},
      })
      .returning({ id: notifications.id });

    if (prefs.inApp) {
      /*
       * `templateKey` and `data` added in P5.11. The socket used to carry the
       * rendered text only, which is enough for a toast and nothing else: a
       * client could show "Confirm 80.00 USD at Streamly" but could not open
       * the challenge it was about, or know which card screen to refresh. The
       * key says what happened; `data` is the same object the inbox row stores,
       * so the socket carries nothing the inbox does not already hold.
       */
      this.gateway.emitToUser(input.userId, 'notification', {
        id: inApp.id,
        title: rendered.title,
        body: rendered.body,
        category: rendered.category,
        templateKey: input.templateKey,
        data: input.vars ?? {},
      });
    }

    if (prefs.email && input.email) {
      await this.deliver(input.userId, 'email', rendered.category, input.email, () =>
        this.emailCh.send({ destination: input.email!, title: rendered.title, body: rendered.body }),
      );
    }
    if (prefs.sms && input.phone) {
      await this.deliver(input.userId, 'sms', rendered.category, input.phone, () =>
        this.smsCh.send({ destination: input.phone!, title: rendered.title, body: rendered.body }),
      );
    }
    if (prefs.push) {
      const tokens = await this.db
        .select({ token: pushTokens.token })
        .from(pushTokens)
        .where(eq(pushTokens.userId, input.userId));
      if (tokens.length) {
        await this.deliver(input.userId, 'push', rendered.category, null, () =>
          this.pushCh.send(tokens.map((t) => t.token), {
            destination: 'push',
            title: rendered.title,
            body: rendered.body,
          }),
        );
      }
    }

    for (const ch of held) {
      await this.db.insert(deliveries).values({
        userId: input.userId,
        channel: ch,
        category: rendered.category,
        destination: ch === 'sms' ? (input.phone ?? null) : null,
        status: 'queued',
        error: 'held: quiet hours',
      });
    }

    return held.length ? { notificationId: inApp.id, held } : { notificationId: inApp.id };
  }

  // --- Quiet hours and the digest (Phase 0–7 audit) ------------------------
  async getSettings(userId: string) {
    return toSettingsView(await this.settingsRow(userId));
  }

  async setSettings(
    userId: string,
    input: {
      quietHours?: { enabled?: boolean; start?: string; end?: string };
      timeZone?: string;
      digest?: { enabled?: boolean; hour?: number };
    },
  ) {
    const current = await this.settingsRow(userId);
    const next = {
      quietEnabled: input.quietHours?.enabled ?? current.quietEnabled,
      quietStart: input.quietHours?.start !== undefined ? fromHhmm(input.quietHours.start) : current.quietStart,
      quietEnd: input.quietHours?.end !== undefined ? fromHhmm(input.quietHours.end) : current.quietEnd,
      timeZone: input.timeZone !== undefined ? safeTimeZone(input.timeZone) : current.timeZone,
      digestEnabled: input.digest?.enabled ?? current.digestEnabled,
      digestHour: input.digest?.hour ?? current.digestHour,
      updatedAt: new Date(),
    };
    await this.db
      .insert(userSettings)
      .values({ userId, ...next })
      .onConflictDoUpdate({ target: userSettings.userId, set: next });
    return this.getSettings(userId);
  }

  /**
   * The daily digest: for everyone whose digest hour it now is (in their own
   * time zone) and who has not had one today, one in-app summary of what they
   * have not read since the last one. Returns how many were sent.
   */
  async sendDigests(now = new Date()): Promise<number> {
    const rows = await this.db.select().from(userSettings).where(eq(userSettings.digestEnabled, true));
    let sent = 0;
    for (const s of rows) {
      const tz = safeTimeZone(s.timeZone);
      const clock = localClock(now, tz);
      if (clock.hour !== s.digestHour) continue;
      if (s.lastDigestAt && localClock(s.lastDigestAt, tz).date === clock.date) continue;
      const since = s.lastDigestAt ?? new Date(now.getTime() - 86_400_000);
      const [{ n }] = await this.db
        .select({ n: count() })
        .from(notifications)
        .where(and(eq(notifications.userId, s.userId), eq(notifications.read, false), gt(notifications.createdAt, since)));
      await this.db.update(userSettings).set({ lastDigestAt: now }).where(eq(userSettings.userId, s.userId));
      if (Number(n) === 0) continue;
      await this.send({ userId: s.userId, templateKey: 'digest.daily', vars: { count: String(n) } }, now);
      sent++;
    }
    return sent;
  }

  private async settingsRow(userId: string) {
    const [row] = await this.db.select().from(userSettings).where(eq(userSettings.userId, userId)).limit(1);
    return (
      row ?? {
        userId,
        quietEnabled: false,
        quietStart: 1320,
        quietEnd: 420,
        timeZone: 'Asia/Karachi',
        digestEnabled: false,
        digestHour: 8,
        lastDigestAt: null,
        updatedAt: new Date(0),
      }
    );
  }

  /**
   * An email to someone with no FinFusion account — a business's customer who
   * was sent an invoice by address. There is no inbox to store it in and no
   * preference to consult, and email is the only channel, so a failure is
   * **thrown** rather than recorded: the caller's outbox retries it, which is
   * the at-least-once promise every other notification gets from its channels.
   */
  async sendEmail(input: { email: string; templateKey: string; vars?: Record<string, string>; locale?: 'en' | 'ur' }): Promise<{ sent: true }> {
    const rendered = render(input.templateKey, input.locale ?? 'en', input.vars ?? {});
    await this.emailCh.send({ destination: input.email, title: rendered.title, body: rendered.body });
    this.logger.log(`email-only ${input.templateKey} sent`);
    return { sent: true };
  }

  private async deliver(
    userId: string,
    ch: 'email' | 'sms' | 'push',
    category: string,
    destination: string | null,
    fn: () => Promise<void>,
  ): Promise<void> {
    try {
      await fn();
      await this.db
        .insert(deliveries)
        .values({ userId, channel: ch, category, destination, status: 'sent' });
    } catch (e) {
      await this.db.insert(deliveries).values({
        userId,
        channel: ch,
        category,
        destination,
        status: 'failed',
        error: String(e),
      });
      this.logger.warn(`${ch} delivery failed: ${String(e)}`);
    }
  }

  // --- Inbox --------------------------------------------------------------
  listInbox(userId: string, unreadOnly = false) {
    const where = unreadOnly
      ? and(eq(notifications.userId, userId), eq(notifications.read, false))
      : eq(notifications.userId, userId);
    return this.db
      .select()
      .from(notifications)
      .where(where)
      .orderBy(desc(notifications.createdAt))
      .limit(100);
  }

  async markRead(userId: string, id: string): Promise<void> {
    const [n] = await this.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
      .limit(1);
    if (!n) throw new NotFoundException('Notification not found');
    await this.db.update(notifications).set({ read: true }).where(eq(notifications.id, id));
  }

  async markAllRead(userId: string): Promise<void> {
    await this.db.update(notifications).set({ read: true }).where(eq(notifications.userId, userId));
  }

  // --- Preferences --------------------------------------------------------
  async getPreferences(userId: string) {
    return this.db.select().from(preferences).where(eq(preferences.userId, userId));
  }

  async setPreference(
    userId: string,
    category: string,
    channels: { email?: boolean; sms?: boolean; push?: boolean; inApp?: boolean },
  ) {
    const existing = await this.prefsRow(userId, category);
    if (existing) {
      await this.db
        .update(preferences)
        .set(channels)
        .where(and(eq(preferences.userId, userId), eq(preferences.category, category)));
    } else {
      await this.db.insert(preferences).values({ userId, category, ...channels });
    }
    return this.prefsFor(userId, category);
  }

  async registerPushToken(userId: string, platform: string, token: string): Promise<void> {
    const [existing] = await this.db
      .select()
      .from(pushTokens)
      .where(eq(pushTokens.token, token))
      .limit(1);
    if (!existing) await this.db.insert(pushTokens).values({ userId, platform, token });
  }

  private async prefsRow(userId: string, category: string) {
    const [row] = await this.db
      .select()
      .from(preferences)
      .where(and(eq(preferences.userId, userId), eq(preferences.category, category)))
      .limit(1);
    return row ?? null;
  }

  private async prefsFor(userId: string, category: string) {
    const row = await this.prefsRow(userId, category);
    return {
      email: row?.email ?? true,
      sms: row?.sms ?? true,
      push: row?.push ?? true,
      inApp: row?.inApp ?? true,
    };
  }
}
