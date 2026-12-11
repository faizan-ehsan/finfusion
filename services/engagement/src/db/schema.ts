import { bigint, bigserial, boolean, index, integer, jsonb, numeric, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * The `engagement` schema. Every table here is created by a migration in
 * `./migrations`, which carries the CHECK constraints this file cannot express;
 * this file is the typed view the service queries through. Read them together.
 */
export const engagement_ = pgSchema('engagement');

// --- Agents ------------------------------------------------------------------

export const AGENT_STATUSES = ['invited', 'draft', 'pending', 'approved', 'rejected', 'suspended'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
export const AGENT_KINDS = ['agent', 'super_agent'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const agents = engagement_.table(
  'agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id').notNull(),
    agentCode: text('agent_code').notNull(),
    businessName: text('business_name'),
    shopAddress: text('shop_address'),
    city: text('city'),
    phone: text('phone'),
    requestedKind: text('requested_kind').$type<AgentKind>().notNull().default('agent'),
    kind: text('kind').$type<AgentKind>(),
    parentAgentId: uuid('parent_agent_id'),
    invitedByUserId: uuid('invited_by_user_id'),
    status: text('status').$type<AgentStatus>().notNull().default('draft'),
    agreementAcceptedAt: timestamp('agreement_accepted_at', { withTimezone: true }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by'),
    decisionNote: text('decision_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ statusIdx: index('agents_status_idx').on(t.status, t.submittedAt) }),
);
export type AgentRow = typeof agents.$inferSelect;

export const AGENT_DOCUMENT_KINDS = ['cnic_front', 'cnic_back', 'shop_photo'] as const;
export type AgentDocumentKind = (typeof AGENT_DOCUMENT_KINDS)[number];

export const agentDocuments = engagement_.table('agent_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<AgentDocumentKind>().notNull(),
  fileKey: text('file_key').notNull(),
  fileName: text('file_name').notNull(),
  contentType: text('content_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type AgentDocumentRow = typeof agentDocuments.$inferSelect;

// --- Agent money operations --------------------------------------------------

export const AGENT_TX_KINDS = ['float_topup', 'float_distribute', 'float_recall', 'cash_in', 'cash_out', 'settlement'] as const;
export type AgentTxKind = (typeof AGENT_TX_KINDS)[number];
export const AGENT_TX_STATUSES = ['pending', 'awaiting_otp', 'posted', 'failed', 'expired', 'canceled'] as const;
export type AgentTxStatus = (typeof AGENT_TX_STATUSES)[number];

export const agentTransactions = engagement_.table('agent_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => agents.id),
  kind: text('kind').$type<AgentTxKind>().notNull(),
  status: text('status').$type<AgentTxStatus>().notNull().default('pending'),
  amountMinor: numeric('amount_minor').notNull(),
  feeMinor: numeric('fee_minor').notNull().default('0'),
  commissionMinor: numeric('commission_minor').notNull().default('0'),
  superAgentId: uuid('super_agent_id').references(() => agents.id),
  superCommissionMinor: numeric('super_commission_minor').notNull().default('0'),
  counterpartyAgentId: uuid('counterparty_agent_id').references(() => agents.id),
  customerUserId: uuid('customer_user_id'),
  entryId: uuid('entry_id'),
  failureCode: text('failure_code'),
  failureMessage: text('failure_message'),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  // P7.2 (migration 0002): the customer's one-time code, and their feed line.
  otpHash: text('otp_hash'),
  otpExpiresAt: timestamp('otp_expires_at', { withTimezone: true }),
  otpAttempts: integer('otp_attempts').notNull().default(0),
  otpSends: integer('otp_sends').notNull().default(0),
  customerLabel: text('customer_label'),
  feedRecordedAt: timestamp('feed_recorded_at', { withTimezone: true }),
});
export type AgentTxRow = typeof agentTransactions.$inferSelect;

// --- Rewards (P7.3, migration 0003) ------------------------------------------

export const CAMPAIGN_KINDS = ['cashback', 'referral', 'mission', 'promo'] as const;
export type CampaignKind = (typeof CAMPAIGN_KINDS)[number];
export const CAMPAIGN_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'ended'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];
export const CAMPAIGN_TRIGGERS = ['bill_paid', 'topup', 'merchant_payment'] as const;
export type CampaignTrigger = (typeof CAMPAIGN_TRIGGERS)[number];

export const campaigns = engagement_.table('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  kind: text('kind').$type<CampaignKind>().notNull(),
  status: text('status').$type<CampaignStatus>().notNull().default('draft'),
  trigger: text('trigger').$type<CampaignTrigger>(),
  category: text('category'),
  percentBps: integer('percent_bps'),
  maxPerGrantMinor: numeric('max_per_grant_minor'),
  perUserLimit: integer('per_user_limit'),
  budgetMinor: numeric('budget_minor').notNull(),
  spentMinor: numeric('spent_minor').notNull().default('0'),
  startsAt: timestamp('starts_at', { withTimezone: true }),
  endsAt: timestamp('ends_at', { withTimezone: true }),
  createdBy: uuid('created_by'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type CampaignRow = typeof campaigns.$inferSelect;

export const REWARD_METRICS = ['bill', 'topup', 'merchant', 'p2p'] as const;
export type RewardMetric = (typeof REWARD_METRICS)[number];

export const rewardEvents = engagement_.table('reward_events', {
  eventId: uuid('event_id').primaryKey(),
  topic: text('topic').notNull(),
  userId: uuid('user_id').notNull(),
  metric: text('metric').$type<RewardMetric>().notNull(),
  sourceId: uuid('source_id').notNull(),
  asset: text('asset').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  category: text('category'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
});
export type RewardEventRow = typeof rewardEvents.$inferSelect;

export const GRANT_KINDS = ['cashback', 'referral_inviter', 'referral_invitee', 'promo', 'mission'] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];

export const rewardGrants = engagement_.table('reward_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => campaigns.id),
  userId: uuid('user_id').notNull(),
  kind: text('kind').$type<GrantKind>().notNull(),
  sourceKind: text('source_kind').notNull(),
  sourceId: uuid('source_id').notNull(),
  amountMinor: numeric('amount_minor').notNull(),
  basisMinor: numeric('basis_minor'),
  description: text('description').notNull(),
  status: text('status').$type<'pending' | 'posted' | 'failed'>().notNull().default('pending'),
  entryId: uuid('entry_id'),
  failureCode: text('failure_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
export type RewardGrantRow = typeof rewardGrants.$inferSelect;

export const pointsTransactions = engagement_.table('points_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  kind: text('kind').$type<'earn' | 'redeem'>().notNull(),
  points: bigint('points', { mode: 'number' }).notNull(),
  valueMinor: numeric('value_minor').notNull(),
  sourceKind: text('source_kind').notNull(),
  sourceId: uuid('source_id').notNull(),
  description: text('description').notNull(),
  status: text('status').$type<'pending' | 'posted' | 'failed'>().notNull().default('pending'),
  entryId: uuid('entry_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
export type PointsTxRow = typeof pointsTransactions.$inferSelect;

export const referralCodes = engagement_.table('referral_codes', {
  userId: uuid('user_id').primaryKey(),
  code: text('code').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const referrals = engagement_.table('referrals', {
  id: uuid('id').primaryKey().defaultRandom(),
  inviterUserId: uuid('inviter_user_id').notNull(),
  inviteeUserId: uuid('invitee_user_id').notNull(),
  code: text('code').notNull(),
  status: text('status').$type<'pending' | 'rewarded'>().notNull().default('pending'),
  qualifyingEvent: uuid('qualifying_event'),
  qualifiedAt: timestamp('qualified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ReferralRow = typeof referrals.$inferSelect;

export const promoCodes = engagement_.table('promo_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => campaigns.id),
  code: text('code').notNull(),
  description: text('description'),
  rewardMinor: numeric('reward_minor').notNull(),
  maxRedemptions: integer('max_redemptions').notNull(),
  redeemedCount: integer('redeemed_count').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type PromoCodeRow = typeof promoCodes.$inferSelect;

export const promoRedemptions = engagement_.table('promo_redemptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  promoId: uuid('promo_id')
    .notNull()
    .references(() => promoCodes.id),
  userId: uuid('user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const promoAttempts = engagement_.table('promo_attempts', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id').notNull(),
  code: text('code').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const MISSION_METRICS = ['bill', 'topup', 'merchant', 'p2p', 'cash_in'] as const;
export type MissionMetric = (typeof MISSION_METRICS)[number];

export const missions = engagement_.table('missions', {
  code: text('code').primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  metric: text('metric').$type<MissionMetric>().notNull(),
  target: integer('target').notNull(),
  period: text('period').$type<'once' | 'week'>().notNull(),
  rewardPoints: integer('reward_points').notNull().default(0),
  rewardMinor: numeric('reward_minor').notNull().default('0'),
  active: boolean('active').notNull().default(true),
  sort: integer('sort').notNull().default(0),
});
export type MissionRow = typeof missions.$inferSelect;

export const missionClaims = engagement_.table('mission_claims', {
  id: uuid('id').primaryKey().defaultRandom(),
  missionCode: text('mission_code')
    .notNull()
    .references(() => missions.code),
  userId: uuid('user_id').notNull(),
  periodKey: text('period_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// --- Statements (P7.4, migration 0004) ---------------------------------------

export const STATEMENT_KINDS = ['monthly', 'tax_summary', 'proof_of_funds'] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];

export const statements = engagement_.table('statements', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  kind: text('kind').$type<StatementKind>().notNull(),
  asset: text('asset').notNull(),
  period: text('period').notNull(),
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
  periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
  openingMinor: numeric('opening_minor').notNull().default('0'),
  closingMinor: numeric('closing_minor').notNull().default('0'),
  creditsMinor: numeric('credits_minor').notNull().default('0'),
  debitsMinor: numeric('debits_minor').notNull().default('0'),
  lineCount: integer('line_count').notNull().default(0),
  purpose: text('purpose'),
  addressee: text('addressee'),
  verificationCode: text('verification_code'),
  fileKey: text('file_key').notNull(),
  fileName: text('file_name').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type StatementRow = typeof statements.$inferSelect;

/** The monthly statement run's progress, one row per closed month (migration 0006). */
export const statementRuns = engagement_.table('statement_runs', {
  period: text('period').primaryKey(),
  cursor: text('cursor'),
  generated: integer('generated').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});
export type StatementRunRow = typeof statementRuns.$inferSelect;

// --- Nano-loans and the credit score (P7.5, migration 0005) ------------------

export const creditScores = engagement_.table('credit_scores', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  score: integer('score').notNull(),
  band: text('band').$type<'ineligible' | 'A' | 'B' | 'C' | 'D' | 'E'>().notNull(),
  limitMinor: numeric('limit_minor').notNull(),
  features: jsonb('features').notNull(),
  factors: jsonb('factors').notNull(),
  version: text('version').notNull(),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const LOAN_STATUSES = ['pending', 'active', 'overdue', 'repaid', 'defaulted', 'recovered', 'failed'] as const;
export type LoanStatus = (typeof LOAN_STATUSES)[number];

export const loans = engagement_.table('loans', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  status: text('status').$type<LoanStatus>().notNull().default('pending'),
  principalMinor: numeric('principal_minor').notNull(),
  chargeMinor: numeric('charge_minor').notNull(),
  principalDueMinor: numeric('principal_due_minor').notNull(),
  chargeDueMinor: numeric('charge_due_minor').notNull(),
  lateFeeDueMinor: numeric('late_fee_due_minor').notNull().default('0'),
  writtenOffMinor: numeric('written_off_minor').notNull().default('0'),
  scoreId: uuid('score_id'),
  score: integer('score'),
  band: text('band'),
  dayLengthSeconds: integer('day_length_seconds').notNull(),
  disbursedAt: timestamp('disbursed_at', { withTimezone: true }),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  defaultAt: timestamp('default_at', { withTimezone: true }).notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  defaultedAt: timestamp('defaulted_at', { withTimezone: true }),
  entryId: uuid('entry_id'),
  writeoffEntryId: uuid('writeoff_entry_id'),
  failureCode: text('failure_code'),
  // An early write-off asked for and not yet approved (migration 0006): all three or none.
  writeOffRequestedBy: uuid('write_off_requested_by'),
  writeOffRequestedAt: timestamp('write_off_requested_at', { withTimezone: true }),
  writeOffNote: text('write_off_note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type LoanRow = typeof loans.$inferSelect;

export const loanInstallments = engagement_.table('loan_installments', {
  id: uuid('id').primaryKey().defaultRandom(),
  loanId: uuid('loan_id')
    .notNull()
    .references(() => loans.id),
  seq: integer('seq').notNull(),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  principalMinor: numeric('principal_minor').notNull(),
  chargeMinor: numeric('charge_minor').notNull(),
  lateFeeMinor: numeric('late_fee_minor').notNull().default('0'),
  status: text('status').$type<'due' | 'overdue' | 'paid' | 'written_off'>().notNull().default('due'),
  paidLate: boolean('paid_late').notNull().default(false),
  paidAt: timestamp('paid_at', { withTimezone: true }),
});
export type LoanInstallmentRow = typeof loanInstallments.$inferSelect;

export const loanRepayments = engagement_.table('loan_repayments', {
  id: uuid('id').primaryKey().defaultRandom(),
  loanId: uuid('loan_id')
    .notNull()
    .references(() => loans.id),
  userId: uuid('user_id').notNull(),
  installmentSeqs: integer('installment_seqs').array().notNull(),
  principalMinor: numeric('principal_minor').notNull(),
  chargeMinor: numeric('charge_minor').notNull(),
  lateFeeMinor: numeric('late_fee_minor').notNull(),
  afterWriteOff: boolean('after_write_off').notNull().default(false),
  status: text('status').$type<'pending' | 'posted' | 'failed'>().notNull().default('pending'),
  entryId: uuid('entry_id'),
  failureCode: text('failure_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
export type LoanRepaymentRow = typeof loanRepayments.$inferSelect;

// --- Idempotency, audit, outbox ----------------------------------------------

export const apiIdempotency = engagement_.table(
  'api_idempotency',
  {
    userId: uuid('user_id').notNull(),
    route: text('route').notNull(),
    key: text('key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.userId, t.route, t.key] }) }),
);

export const auditLog = engagement_.table('audit_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  subjectKind: text('subject_kind').notNull(),
  subjectId: uuid('subject_id'),
  actorKind: text('actor_kind').notNull(),
  actorId: uuid('actor_id'),
  action: text('action').notNull(),
  detail: jsonb('detail').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const outbox = engagement_.table(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topic: text('topic').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => ({ pendingIdx: index('engagement_outbox_pending_idx').on(t.publishedAt, t.createdAt) }),
);

export const schema = {
  agents,
  agentDocuments,
  agentTransactions,
  campaigns,
  rewardEvents,
  rewardGrants,
  pointsTransactions,
  referralCodes,
  referrals,
  promoCodes,
  promoRedemptions,
  promoAttempts,
  missions,
  missionClaims,
  statements,
  statementRuns,
  creditScores,
  loans,
  loanInstallments,
  loanRepayments,
  apiIdempotency,
  auditLog,
  outbox,
};
