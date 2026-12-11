import {
  pgSchema,
  uuid,
  text,
  timestamp,
  boolean,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/** Profile tables in the shared identity schema. */
export const identity = pgSchema('identity');

export const profileType = identity.enum('profile_type', ['personal', 'business', 'freelancer']);
export const memberRole = identity.enum('member_role', ['owner', 'admin', 'member', 'viewer']);

/**
 * Pointer to the auth service's `identity.users` table — the same physical row,
 * declared here with only the columns this service is allowed to touch.
 *
 * `email` and `phone` are read-only from here: auth owns verification and
 * uniqueness. They are declared because M03 resolves a payment recipient by
 * email or phone as well as by @tag, and reaching across a service boundary
 * with raw SQL would be worse than declaring the two columns we read.
 */
export const users = identity.table('users', {
  id: uuid('id').primaryKey(),
  tag: text('tag'),
  tier: text('tier'),
  email: text('email'),
  phone: text('phone'),
  status: text('status'),
});

export const profiles = identity.table(
  'profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id').notNull(),
    type: profileType('type').notNull().default('personal'),
    displayName: text('display_name').notNull(),
    legalName: text('legal_name'),
    avatarKey: text('avatar_key'),
    primaryCurrency: text('primary_currency').notNull().default('USD'),
    locale: text('locale').notNull().default('en'),
    country: text('country'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ byOwner: index('profiles_owner_idx').on(t.ownerUserId) }),
);

export const profileMembers = identity.table(
  'profile_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    profileId: uuid('profile_id')
      .notNull()
      .references(() => profiles.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    role: memberRole('role').notNull().default('member'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ uq: uniqueIndex('profile_members_uq').on(t.profileId, t.userId) }),
);

export const contacts = identity.table(
  'contacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id').notNull(),
    name: text('name').notNull(),
    tag: text('tag'),
    email: text('email'),
    phone: text('phone'),
    favorite: boolean('favorite').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ byOwner: index('contacts_owner_idx').on(t.ownerUserId) }),
);

export const schema = { users, profiles, profileMembers, contacts };
