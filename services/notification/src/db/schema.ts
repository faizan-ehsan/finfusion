import {
  pgSchema,
  uuid,
  text,
  timestamp,
  boolean,
  jsonb,
  index,
  uniqueIndex,
  smallint,
} from 'drizzle-orm/pg-core';

/** Notification service owns the "notify" schema. */
export const notify = pgSchema('notify');

export const channel = notify.enum('notify_channel', ['email', 'sms', 'push', 'in_app']);
export const deliveryStatus = notify.enum('delivery_status', ['queued', 'sent', 'failed']);

export const notifications = notify.table(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    data: jsonb('data'),
    read: boolean('read').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ byUser: index('notifications_user_idx').on(t.userId, t.read) }),
);

export const deliveries = notify.table('notification_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  channel: channel('channel').notNull(),
  category: text('category').notNull(),
  destination: text('destination'),
  status: deliveryStatus('status').notNull().default('queued'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const preferences = notify.table(
  'notification_preferences',
  {
    userId: uuid('user_id').notNull(),
    category: text('category').notNull(),
    email: boolean('email').notNull().default(true),
    sms: boolean('sms').notNull().default(true),
    push: boolean('push').notNull().default(true),
    inApp: boolean('in_app').notNull().default(true),
  },
  (t) => ({ uq: uniqueIndex('preferences_uq').on(t.userId, t.category) }),
);

export const pushTokens = notify.table(
  'push_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    platform: text('platform').notNull(),
    token: text('token').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ uq: uniqueIndex('push_tokens_uq').on(t.token) }),
);

/** Quiet hours and the daily digest, per person (migration 0002). */
export const userSettings = notify.table('user_settings', {
  userId: uuid('user_id').primaryKey(),
  quietEnabled: boolean('quiet_enabled').notNull().default(false),
  quietStart: smallint('quiet_start').notNull().default(1320),
  quietEnd: smallint('quiet_end').notNull().default(420),
  timeZone: text('time_zone').notNull().default('Asia/Karachi'),
  digestEnabled: boolean('digest_enabled').notNull().default(false),
  digestHour: smallint('digest_hour').notNull().default(8),
  lastDigestAt: timestamp('last_digest_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schema = { notifications, deliveries, preferences, pushTokens, userSettings };
