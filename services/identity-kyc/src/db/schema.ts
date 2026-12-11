import { pgSchema, uuid, text, timestamp, integer, boolean, jsonb, index } from 'drizzle-orm/pg-core';

/**
 * KYC tables live in the shared "identity" bounded-context schema alongside
 * auth. The kyc service references users by id (updates tier on approval) but
 * owns the kyc_* tables.
 */
export const identity = pgSchema('identity');

export const kycStatus = identity.enum('kyc_status', [
  'draft',
  'pending',
  'in_review',
  'approved',
  'rejected',
  'more_info',
]);
export const kycType = identity.enum('kyc_type', ['personal', 'business']);

// Pointer to the auth-owned users table (for tier updates only).
export const users = identity.table('users', {
  id: uuid('id').primaryKey(),
  tier: text('tier'),
});

export const kycCases = identity.table(
  'kyc_cases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    type: kycType('type').notNull().default('personal'),
    status: kycStatus('status').notNull().default('draft'),
    targetTier: text('target_tier').notNull().default('tier1'),
    livenessPassed: boolean('liveness_passed').notNull().default(false),
    sanctionsHit: boolean('sanctions_hit').notNull().default(false),
    riskScore: integer('risk_score').notNull().default(0),
    reason: text('reason'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: text('decided_by'),
    /**
     * What a business case verifies — the merchant id (M06, migration 0003).
     * Null for a personal case, and for a legacy `business`-tier application
     * that is about the user themselves.
     */
    subjectRef: uuid('subject_ref'),
    subjectName: text('subject_name'),
    /** When the reviewers were told this case is past its review deadline (migration 0004). */
    slaRemindedAt: timestamp('sla_reminded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byUser: index('kyc_cases_user_idx').on(t.userId),
    byStatus: index('kyc_cases_status_idx').on(t.status),
  }),
);

export const kycDocuments = identity.table(
  'kyc_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => kycCases.id, { onDelete: 'cascade' }),
    docType: text('doc_type').notNull(),
    storageKey: text('storage_key').notNull(),
    extracted: jsonb('extracted'),
    qualityOk: boolean('quality_ok').notNull().default(true),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Set when a newer upload of the same `docType` replaces this one. Rejected
     * attempts are kept rather than deleted: a KYC audit trail has to show what
     * was submitted and when, including what was turned down.
     */
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
  },
  (t) => ({ byCase: index('kyc_documents_case_idx').on(t.caseId) }),
);

export const kycDecisions = identity.table('kyc_decisions', {
  id: uuid('id').primaryKey().defaultRandom(),
  caseId: uuid('case_id')
    .notNull()
    .references(() => kycCases.id, { onDelete: 'cascade' }),
  decision: text('decision').notNull(),
  reason: text('reason'),
  reviewer: text('reviewer'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schema = { users, kycCases, kycDocuments, kycDecisions };
