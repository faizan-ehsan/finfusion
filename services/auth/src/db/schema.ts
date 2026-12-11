import {
  pgSchema,
  uuid,
  text,
  boolean,
  timestamp,
  integer,
  index,
  uniqueIndex,
  bigserial,
  jsonb,
} from 'drizzle-orm/pg-core';

/**
 * Auth/identity schema (schema-per-service: "identity").
 * All PII-sensitive fields that need encryption at rest use the field-level
 * AES-256-GCM helper in the service layer before storage (see crypto.service).
 */
export const identity = pgSchema('identity');

export const userStatus = identity.enum('user_status', ['active', 'locked', 'pending_deletion']);
export const userTier = identity.enum('user_tier', ['tier0', 'tier1', 'tier2', 'business']);
export const otpChannel = identity.enum('otp_channel', ['email', 'sms']);
export const otpPurpose = identity.enum('otp_purpose', [
  'signup_verify',
  'login_2fa',
  'password_reset',
  'step_up',
]);

export const users = identity.table(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email'),
    phone: text('phone'),
    tag: text('tag'),
    status: userStatus('status').notNull().default('pending_deletion'),
    tier: userTier('tier').notNull().default('tier0'),
    emailVerified: boolean('email_verified').notNull().default(false),
    phoneVerified: boolean('phone_verified').notNull().default(false),
    mfaEnabled: boolean('mfa_enabled').notNull().default(false),
    antiPhishingCode: text('anti_phishing_code'),
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    emailUq: uniqueIndex('users_email_uq').on(t.email),
    phoneUq: uniqueIndex('users_phone_uq').on(t.phone),
    tagUq: uniqueIndex('users_tag_uq').on(t.tag),
  }),
);

export const credentials = identity.table('credentials', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  passwordHash: text('password_hash').notNull(),
  algo: text('algo').notNull().default('argon2id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const devices = identity.table(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    name: text('name'),
    trusted: boolean('trusted').notNull().default(false),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byUser: index('devices_user_idx').on(t.userId),
    fpUq: uniqueIndex('devices_user_fp_uq').on(t.userId, t.fingerprint),
  }),
);

/** A refresh-token family. Detecting reuse of any token in a family revokes the whole family. */
export const refreshFamilies = identity.table('refresh_families', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revoked: boolean('revoked').notNull().default(false),
  revokedReason: text('revoked_reason'),
});

export const refreshTokens = identity.table(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    familyId: uuid('family_id')
      .notNull()
      .references(() => refreshFamilies.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
    used: boolean('used').notNull().default(false),
    replacedById: uuid('replaced_by_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    hashUq: uniqueIndex('refresh_tokens_hash_uq').on(t.tokenHash),
    byFamily: index('refresh_tokens_family_idx').on(t.familyId),
  }),
);

export const sessions = identity.table(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').references(() => refreshFamilies.id, { onDelete: 'set null' }),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revoked: boolean('revoked').notNull().default(false),
  },
  (t) => ({
    byUser: index('sessions_user_idx').on(t.userId),
  }),
);

export const otpChallenges = identity.table(
  'otp_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    destination: text('destination').notNull(),
    channel: otpChannel('channel').notNull(),
    purpose: otpPurpose('purpose').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    consumed: boolean('consumed').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byDest: index('otp_dest_idx').on(t.destination, t.purpose),
  }),
);

export const totpSecrets = identity.table('totp_secrets', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secretEnc: text('secret_enc').notNull(),
  confirmed: boolean('confirmed').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webauthnCredentials = identity.table(
  'webauthn_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    credUq: uniqueIndex('webauthn_cred_uq').on(t.credentialId),
    byUser: index('webauthn_user_idx').on(t.userId),
  }),
);

/** A login that still needs its second factor (migration 0002). Only the token's keyed hash is kept. */
export const mfaChallenges = identity.table(
  'mfa_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    deviceFingerprint: text('device_fingerprint'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    attempts: integer('attempts').notNull().default(0),
    consumed: boolean('consumed').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    hashUq: uniqueIndex('mfa_challenges_hash_uq').on(t.tokenHash),
    byUser: index('mfa_challenges_user_idx').on(t.userId),
  }),
);

/** One-time 2FA recovery codes (migration 0002). */
export const recoveryCodes = identity.table(
  'recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    hashUq: uniqueIndex('recovery_codes_hash_uq').on(t.codeHash),
    byUser: index('recovery_codes_user_idx').on(t.userId),
  }),
);

/** The append-only security audit trail (migration 0002; a trigger refuses UPDATE and DELETE). */
export const auditEvents = identity.table(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id'),
    action: text('action').notNull(),
    outcome: text('outcome').notNull().$type<'success' | 'failure'>(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    detail: jsonb('detail').notNull().$type<Record<string, unknown>>().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byUser: index('audit_events_user_idx').on(t.userId, t.createdAt),
    byAction: index('audit_events_action_idx').on(t.action, t.createdAt),
  }),
);

/** RS256 signing keys, newest active (migration 0002). */
export const signingKeys = identity.table('signing_keys', {
  kid: text('kid').primaryKey(),
  privateKeyEnc: text('private_key_enc').notNull(),
  publicKeyPem: text('public_key_pem').notNull(),
  status: text('status').notNull().$type<'active' | 'retiring' | 'retired'>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
});

export const schema = {
  users,
  credentials,
  devices,
  refreshFamilies,
  refreshTokens,
  sessions,
  otpChallenges,
  totpSecrets,
  webauthnCredentials,
  mfaChallenges,
  recoveryCodes,
  auditEvents,
  signingKeys,
};
