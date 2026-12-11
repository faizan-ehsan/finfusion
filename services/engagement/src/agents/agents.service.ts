import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, limitedList, parseLimit, type Page } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { AGENT_ASSET, coa, engagementTemplates, type LedgerEntryInput } from '@finfusion/ledger-kit';
import { DB, type EngagementDb } from '../db/db.module.js';
import {
  AGENT_DOCUMENT_KINDS,
  AGENT_KINDS,
  agentDocuments,
  agentTransactions,
  agents,
  type AgentDocumentKind,
  type AgentDocumentRow,
  type AgentKind,
  type AgentRow,
  type AgentStatus,
  type AgentTxKind,
  type AgentTxRow,
} from '../db/schema.js';
import type { Executor } from '../db/executor.js';
import { loadEngagementEnv } from '../config/env.js';
import { MoneyClient } from '../clients/money.client.js';
import { KycClient, tierAtLeast } from '../clients/kyc.client.js';
import { ProfileClient } from '../clients/profile.client.js';
import { S3Client } from '../storage/s3.client.js';
import { enqueueEvent } from '../events/outbox.js';
import { audit, SYSTEM, type Actor } from '../audit/audit.js';
import { EngagementMetrics } from '../metrics/engagement.metrics.js';
import { randomDigits } from '../crypto/secrets.js';
import { toPaisa, toRupees } from '../common/money.js';
import {
  FILE_TYPES,
  MAX_FILE_BYTES,
  isUniqueViolation,
  isUuid,
  keysetOrder,
  keysetPage,
  keysetWhere,
  keysetOrderOldest,
  keysetWhereOldest,
  safeName,
  sniffMatches,
  text,
  where,
  type UploadedFile,
} from '../common/query.js';
import { agentTxView, agentView, documentView, type AgentView } from './views.js';
import { enqueueCashCompleted, enqueueSettled } from './cash-events.js';

/** Every document an applicant must send before they can submit. */
export const REQUIRED_DOCUMENTS: readonly AgentDocumentKind[] = AGENT_DOCUMENT_KINDS;

/** Below this, an agent cannot serve even a small cash-in — the float-health line on the dashboard. */
export const LOW_FLOAT_MINOR = 500_000n;

/** A pending money operation older than this is re-posted by the job, with the same key. */
const RECONCILE_AFTER_MS = 30_000;

/** Statuses from which the applicant may still edit their application. */
const EDITABLE: readonly AgentStatus[] = ['invited', 'draft', 'rejected'];

/**
 * The agent network (M07, P7.1): applying to become an agent, a reviewer's
 * decision, a super-agent's network of sub-agents, and the two float movements
 * that do not involve a customer — topping up from the owner's own wallet
 * (S33) and moving float down or up the hierarchy (S34). Cash with a customer
 * and settlement (P7.2) are `CashService`, built on the shape below.
 *
 * ## How a money operation runs
 *
 * One shape for every operation here and in P7.2: a row is written `pending` in
 * its own transaction, the entry is posted with a key derived from the row,
 * then the row is marked `posted` with the entry id. A refusal from the ledger
 * (I4 — not enough float, not enough in the wallet) marks it `failed` and is the
 * answer. An outage leaves it `pending`, and the job re-posts it with the same
 * key, so a request that timed out after the ledger wrote can never post twice
 * and a request that never reached it is completed or failed — never lost.
 */
@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);
  private readonly env = loadEngagementEnv();

  constructor(
    @Inject(DB) private readonly handle: EngagementDb,
    private readonly money: MoneyClient,
    private readonly kyc: KycClient,
    private readonly profile: ProfileClient,
    private readonly s3: S3Client,
    @Optional() private readonly metrics?: EngagementMetrics,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Reading -----------------------------------------------------------------

  async rowOfOwner(userId: string): Promise<AgentRow | null> {
    const [row] = await this.db.select().from(agents).where(eq(agents.ownerUserId, userId)).limit(1);
    return row ?? null;
  }

  async rowById(agentId: string): Promise<AgentRow> {
    if (!isUuid(agentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Agent not found');
    const [row] = await this.db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Agent not found');
    return row;
  }

  async txById(id: string): Promise<AgentTxRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Operation not found');
    const [row] = await this.db.select().from(agentTransactions).where(eq(agentTransactions.id, id)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Operation not found');
    return row;
  }

  /** The signed-in person's approved, active agent — or a refusal that says why not. */
  async activeAgentOf(userId: string): Promise<AgentRow> {
    const row = await this.rowOfOwner(userId);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'You are not an agent yet. Apply first.', [{ issue: 'not_an_agent' }]);
    if (row.status === 'suspended') {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Your agent account is suspended.', [{ issue: 'agent_suspended' }]);
    }
    if (row.status !== 'approved') {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Your agent application has not been approved yet.', [{ issue: 'agent_not_approved' }]);
    }
    return row;
  }

  async balances(agentId: string): Promise<{ floatMinor: bigint; commissionMinor: bigint }> {
    const [floatMinor, commissionMinor] = await Promise.all([
      this.money.balance(coa.agent(agentId, AGENT_ASSET, 'FLOAT').code),
      this.money.balance(coa.agent(agentId, AGENT_ASSET, 'COMMISSION').code),
    ]);
    return { floatMinor, commissionMinor };
  }

  /** `GET /agents/me` — whatever the person's relationship to the network is, including none. */
  async me(userId: string, tier: string | undefined): Promise<{ agent: AgentView | null; eligible: boolean; tier: string }> {
    const row = await this.rowOfOwner(userId);
    const eligible = tierAtLeast(tier, 'tier1');
    if (!row) return { agent: null, eligible, tier: tier ?? 'tier0' };
    return { agent: await this.fullView(row), eligible, tier: tier ?? 'tier0' };
  }

  /** An agent with its documents, its parent's name, its balances (once approved) and its network size. */
  async fullView(row: AgentRow): Promise<AgentView> {
    const docs = await this.latestDocuments(row.id);
    const parent = row.parentAgentId ? await this.rowById(row.parentAgentId) : null;
    const [{ n }] = (await this.db.execute(sql`
      SELECT count(*)::int AS n FROM engagement.agents WHERE parent_agent_id = ${row.id} AND status IN ('approved','suspended')
    `)) as unknown as Array<{ n: number }>;
    const balances = row.status === 'approved' || row.status === 'suspended' ? await this.balances(row.id) : null;
    return agentView(row, {
      documents: docs.map(documentView),
      parent,
      subAgentCount: n,
      balances,
      lowFloatMinor: LOW_FLOAT_MINOR,
    });
  }

  private async latestDocuments(agentId: string): Promise<AgentDocumentRow[]> {
    const rows = await this.db.select().from(agentDocuments).where(eq(agentDocuments.agentId, agentId)).orderBy(desc(agentDocuments.createdAt));
    const seen = new Set<string>();
    return rows.filter((r) => (seen.has(r.kind) ? false : (seen.add(r.kind), true)));
  }

  // --- Applying ----------------------------------------------------------------

  /** `POST /agents/onboard` — start or edit an application. Nothing is sent to a reviewer until `submit`. */
  async saveApplication(
    userId: string,
    input: { businessName?: unknown; shopAddress?: unknown; city?: unknown; phone?: unknown; requestedKind?: unknown },
  ): Promise<AgentView> {
    const fields = {
      businessName: text(input.businessName, 'businessName', 120, { min: 2, optional: true }),
      shopAddress: text(input.shopAddress, 'shopAddress', 300, { min: 5, optional: true }),
      city: text(input.city, 'city', 80, { min: 2, optional: true }),
      phone: phone(input.phone),
    };
    const requestedKind = kindOf(input.requestedKind, 'requestedKind');
    const existing = await this.rowOfOwner(userId);

    if (existing) {
      if (!EDITABLE.includes(existing.status)) {
        throw new DomainError(ErrorCode.CONFLICT, statusRefusal(existing.status), [{ issue: `agent_${existing.status}` }]);
      }
      // An invited sub-agent is always an agent: a network is one level deep.
      const kind = existing.parentAgentId ? 'agent' : (requestedKind ?? existing.requestedKind);
      await this.db.transaction(async (tx) => {
        await tx
          .update(agents)
          .set({
            ...defined(fields),
            requestedKind: kind,
            status: 'draft',
            updatedAt: new Date(),
          })
          .where(eq(agents.id, existing.id));
        await audit(tx, { kind: 'agent', id: existing.id }, { kind: 'user', id: userId }, 'agent.application_updated', { fields: Object.keys(defined(fields)) });
      });
      return this.fullView(await this.rowById(existing.id));
    }

    const id = await this.withFreshCode(async (code) => {
      const [row] = await this.db
        .insert(agents)
        .values({
          ownerUserId: userId,
          agentCode: code,
          ...defined(fields),
          requestedKind: requestedKind ?? 'agent',
          status: 'draft',
        })
        .returning({ id: agents.id });
      return row.id;
    });
    await audit(this.db, { kind: 'agent', id }, { kind: 'user', id: userId }, 'agent.application_started');
    return this.fullView(await this.rowById(id));
  }

  /** `POST /agents/onboard/documents` — one of the three papers. A newer one of the same kind replaces it. */
  async addDocument(userId: string, kind: unknown, file: UploadedFile | undefined): Promise<AgentView> {
    const row = await this.rowOfOwner(userId);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Start your application first.', [{ issue: 'not_an_agent' }]);
    if (!EDITABLE.includes(row.status)) {
      throw new DomainError(ErrorCode.CONFLICT, statusRefusal(row.status), [{ issue: `agent_${row.status}` }]);
    }
    if (typeof kind !== 'string' || !(AGENT_DOCUMENT_KINDS as readonly string[]).includes(kind)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'kind must be cnic_front, cnic_back or shop_photo', [{ field: 'kind', issue: 'malformed' }]);
    }
    if (!file || !file.buffer || file.size === 0) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Attach the file', [{ field: 'file', issue: 'required' }]);
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A document can be at most 4 MB', [{ field: 'file', issue: 'too_large' }]);
    }
    const ext = FILE_TYPES[file.mimetype];
    if (!ext || !sniffMatches(file.mimetype, file.buffer)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A document must be a PDF, or a PNG or JPEG image', [{ field: 'file', issue: 'unsupported_type' }]);
    }
    const docId = randomUUID();
    const key = `engagement/agents/${row.id}/${docId}.${ext}`;
    await this.s3.put(key, file.buffer, file.mimetype);
    await this.db.transaction(async (tx) => {
      await tx.insert(agentDocuments).values({
        id: docId,
        agentId: row.id,
        kind: kind as AgentDocumentKind,
        fileKey: key,
        fileName: safeName(file.originalname, ext, kind),
        contentType: file.mimetype,
        sizeBytes: file.size,
      });
      if (row.status === 'invited' || row.status === 'rejected') {
        await tx.update(agents).set({ status: 'draft', updatedAt: new Date() }).where(eq(agents.id, row.id));
      }
      await audit(tx, { kind: 'agent', id: row.id }, { kind: 'user', id: userId }, 'agent.document_added', { documentId: docId, kind });
    });
    return this.fullView(await this.rowById(row.id));
  }

  /** A document's bytes — for its owner, or a reviewer. Served as an attachment, never inline. */
  async documentFile(agentId: string, documentId: string): Promise<{ body: Buffer; filename: string; contentType: string }> {
    if (!isUuid(documentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Document not found');
    const [doc] = await this.db
      .select()
      .from(agentDocuments)
      .where(and(eq(agentDocuments.id, documentId), eq(agentDocuments.agentId, agentId)))
      .limit(1);
    if (!doc) throw new DomainError(ErrorCode.NOT_FOUND, 'Document not found');
    const body = await this.s3.get(doc.fileKey);
    if (!body) throw new DomainError(ErrorCode.NOT_FOUND, 'Document not found');
    return { body, filename: doc.fileName, contentType: doc.contentType };
  }

  /** `POST /agents/onboard/submit` — details, all three papers, the agreement, and a verified identity. */
  async submit(userId: string, tier: string | undefined, agreementAccepted: unknown): Promise<AgentView> {
    const row = await this.rowOfOwner(userId);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Start your application first.', [{ issue: 'not_an_agent' }]);
    if (row.status === 'pending') throw new DomainError(ErrorCode.CONFLICT, 'Your application is already waiting for review.', [{ issue: 'agent_pending' }]);
    if (!EDITABLE.includes(row.status)) {
      throw new DomainError(ErrorCode.CONFLICT, statusRefusal(row.status), [{ issue: `agent_${row.status}` }]);
    }
    if (agreementAccepted !== true) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Accept the agent agreement to submit', [{ field: 'agreementAccepted', issue: 'required' }]);
    }
    // An agent handles other people's cash: their own identity must be verified.
    // Read live, not from the token — a downgrade takes effect at once.
    const liveTier = await this.kyc.tierOf(userId);
    if (!tierAtLeast(liveTier, 'tier1') && !tierAtLeast(tier, 'tier1')) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Verify your identity (KYC) before applying to be an agent.', [{ issue: 'kyc_required' }]);
    }
    const missing: string[] = [];
    if (!row.businessName) missing.push('businessName');
    if (!row.shopAddress) missing.push('shopAddress');
    if (!row.city) missing.push('city');
    if (!row.phone) missing.push('phone');
    const docs = new Set((await this.latestDocuments(row.id)).map((d) => d.kind));
    for (const k of REQUIRED_DOCUMENTS) if (!docs.has(k)) missing.push(k);
    if (missing.length > 0) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `Your application is missing: ${missing.join(', ')}`,
        missing.map((field) => ({ field, issue: 'required' })),
      );
    }
    const now = new Date();
    await this.db.transaction(async (tx) => {
      await tx
        .update(agents)
        .set({ status: 'pending', agreementAcceptedAt: now, submittedAt: now, decidedAt: null, decidedBy: null, decisionNote: null, updatedAt: now })
        .where(eq(agents.id, row.id));
      await audit(tx, { kind: 'agent', id: row.id }, { kind: 'user', id: userId }, 'agent.application_submitted');
    });
    return this.fullView(await this.rowById(row.id));
  }

  /** `POST /agents/onboard/decline` — say no to a super-agent's invitation. The row goes; nothing was decided. */
  async declineInvitation(userId: string): Promise<{ declined: true }> {
    const row = await this.rowOfOwner(userId);
    if (!row || !row.parentAgentId || !['invited', 'draft'].includes(row.status)) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'There is no invitation to decline.');
    }
    await this.db.transaction(async (tx) => {
      await tx.delete(agentDocuments).where(eq(agentDocuments.agentId, row.id));
      await tx.delete(agents).where(eq(agents.id, row.id));
      await audit(tx, { kind: 'agent', id: row.parentAgentId }, { kind: 'user', id: userId }, 'agent.invitation_declined', { agentId: row.id });
    });
    return { declined: true };
  }

  // --- The reviewer ------------------------------------------------------------

  /**
   * Who may decide: a listed reviewer (any signed-in account in development),
   * and never the applicant or the applicant's own super-agent — the same
   * conflict rule as the dispute reviewers (P6.8).
   */
  async assertReviewer(reviewerId: string, row: AgentRow | null): Promise<void> {
    const allowed = this.env.PLATFORM_REVIEWER_IDS;
    if (allowed.length > 0 && !allowed.includes(reviewerId)) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Only a FinFusion reviewer can do this.', [{ issue: 'not_a_reviewer' }]);
    }
    if (!row) return;
    if (row.ownerUserId === reviewerId) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'You cannot review your own application.', [{ issue: 'own_application' }]);
    }
    if (row.parentAgentId) {
      const parent = await this.rowById(row.parentAgentId);
      if (parent.ownerUserId === reviewerId) {
        throw new DomainError(ErrorCode.FORBIDDEN, 'You cannot review an agent in your own network.', [{ issue: 'own_network' }]);
      }
    }
  }

  /** `GET /admin/agents` — the queue (`pending`, oldest first) or any other status (newest first). */
  async adminList(q: { status?: string; kind?: string; limit?: string; cursor?: string }): Promise<Page<AgentView>> {
    const status = (q.status ?? 'pending') as AgentStatus;
    if (!['invited', 'draft', 'pending', 'approved', 'rejected', 'suspended'].includes(status)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Unknown status', [{ field: 'status', issue: 'malformed' }]);
    }
    const kind = q.kind ? kindOf(q.kind, 'kind') : null;
    const limit = parseLimit(q.limit);
    const queue = status === 'pending';
    const rows = await this.db
      .select()
      .from(agents)
      .where(
        where(
          eq(agents.status, status),
          kind ? eq(agents.kind, kind) : undefined,
          queue ? keysetWhereOldest(agents.createdAt, agents.id, q.cursor) : keysetWhere(agents.createdAt, agents.id, q.cursor),
        ),
      )
      .orderBy(...(queue ? keysetOrderOldest(agents.createdAt, agents.id) : keysetOrder(agents.createdAt, agents.id)))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    return { data: await Promise.all(page.data.map((r) => this.fullView(r))), meta: page.meta };
  }

  /** `GET /admin/agents/:id` — the application, its papers, its network and its recent money. */
  async adminDetail(agentId: string): Promise<{ agent: AgentView; subAgents: AgentView[]; recent: ReturnType<typeof agentTxView>[] }> {
    const row = await this.rowById(agentId);
    const subs = await this.db.select().from(agents).where(eq(agents.parentAgentId, row.id)).orderBy(desc(agents.createdAt)).limit(50);
    const recent = await this.db
      .select()
      .from(agentTransactions)
      .where(or(eq(agentTransactions.agentId, row.id), eq(agentTransactions.counterpartyAgentId, row.id)))
      .orderBy(desc(agentTransactions.createdAt))
      .limit(20);
    return {
      agent: await this.fullView(row),
      subAgents: await Promise.all(subs.map((s) => this.fullView(s))),
      recent: recent.map((t) => agentTxView(t, row.id)),
    };
  }

  /** `POST /admin/agents/:id/decide` — approve (as an agent or a super-agent) or reject, with a note. */
  async decide(reviewerId: string, agentId: string, input: { decision?: unknown; kind?: unknown; note?: unknown }): Promise<AgentView> {
    const row = await this.rowById(agentId);
    await this.assertReviewer(reviewerId, row);
    if (row.status !== 'pending') {
      throw new DomainError(ErrorCode.CONFLICT, 'Only an application waiting for review can be decided.', [{ issue: `agent_${row.status}` }]);
    }
    const decision = input.decision;
    if (decision !== 'approve' && decision !== 'reject') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'decision must be approve or reject', [{ field: 'decision', issue: 'malformed' }]);
    }
    const note = text(input.note, 'note', 500, { optional: decision === 'approve' });
    let kind: AgentKind = kindOf(input.kind, 'kind') ?? row.requestedKind;
    // A sub-agent is an agent: networks are one level deep.
    if (row.parentAgentId) kind = 'agent';
    const now = new Date();
    const status: AgentStatus = decision === 'approve' ? 'approved' : 'rejected';
    await this.db.transaction(async (tx) => {
      await tx
        .update(agents)
        .set({ status, kind: decision === 'approve' ? kind : null, decidedAt: now, decidedBy: reviewerId, decisionNote: note, updatedAt: now })
        .where(eq(agents.id, row.id));
      await audit(tx, { kind: 'agent', id: row.id }, { kind: 'reviewer', id: reviewerId }, `agent.${status}`, { kind, note });
      await this.statusEvent(tx, { ...row, kind: decision === 'approve' ? kind : null }, decision === 'approve' ? 'approved' : 'rejected', note);
    });
    this.logger.log(`agent ${row.agentCode} ${status} by ${reviewerId}`);
    return this.fullView(await this.rowById(row.id));
  }

  /** `POST /admin/agents/:id/suspend` and `/reinstate`. A suspended agent keeps their money and cannot move it. */
  async setSuspended(reviewerId: string, agentId: string, suspended: boolean, noteRaw: unknown): Promise<AgentView> {
    const row = await this.rowById(agentId);
    await this.assertReviewer(reviewerId, row);
    const from: AgentStatus = suspended ? 'approved' : 'suspended';
    if (row.status !== from) {
      throw new DomainError(ErrorCode.CONFLICT, suspended ? 'Only an approved agent can be suspended.' : 'Only a suspended agent can be reinstated.', [
        { issue: `agent_${row.status}` },
      ]);
    }
    const note = text(noteRaw, 'note', 500, { optional: !suspended });
    await this.db.transaction(async (tx) => {
      await tx
        .update(agents)
        .set({ status: suspended ? 'suspended' : 'approved', decisionNote: note, updatedAt: new Date() })
        .where(eq(agents.id, row.id));
      await audit(tx, { kind: 'agent', id: row.id }, { kind: 'reviewer', id: reviewerId }, suspended ? 'agent.suspended' : 'agent.reinstated', { note });
      await this.statusEvent(tx, row, suspended ? 'suspended' : 'reinstated', note);
    });
    return this.fullView(await this.rowById(row.id));
  }

  private async statusEvent(
    tx: Executor,
    row: AgentRow,
    change: 'invited' | 'approved' | 'rejected' | 'suspended' | 'reinstated',
    note: string | null,
    superAgentName: string | null = null,
  ): Promise<void> {
    await enqueueEvent(tx, Topics.agent.statusChanged, row.id, {
      agentId: row.id,
      agentCode: row.agentCode,
      ownerUserId: row.ownerUserId,
      change,
      kind: row.kind ?? null,
      businessName: row.businessName ?? null,
      note,
      superAgentName,
    });
  }

  // --- The network -------------------------------------------------------------

  /** `GET /agents/network` — a super-agent's sub-agents, each with their float and commission. */
  async network(userId: string): Promise<Page<AgentView>> {
    const me = await this.superAgentOf(userId);
    const subs = await this.db.select().from(agents).where(eq(agents.parentAgentId, me.id)).orderBy(desc(agents.createdAt)).limit(201);
    const page = limitedList(subs, 200);
    return { data: await Promise.all(page.data.map((s) => this.fullView(s))), meta: page.meta };
  }

  /** `POST /agents/network/invite` — ask someone to join as a sub-agent. They still apply, and a reviewer still decides. */
  async invite(userId: string, handleRaw: unknown): Promise<AgentView> {
    const me = await this.superAgentOf(userId);
    const handle = text(handleRaw, 'handle', 120, { min: 2 });
    const target = await this.profile.resolve(handle!);
    if (target.userId === userId) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'You cannot invite yourself.', [{ field: 'handle', issue: 'self' }]);
    const existing = await this.rowOfOwner(target.userId);
    if (existing) {
      throw new DomainError(ErrorCode.CONFLICT, `${target.displayName} already has an agent account or application.`, [{ issue: 'already_agent' }]);
    }
    const id = await this.withFreshCode(async (code) => {
      const [row] = await this.db
        .insert(agents)
        .values({ ownerUserId: target.userId, agentCode: code, requestedKind: 'agent', parentAgentId: me.id, invitedByUserId: userId, status: 'invited' })
        .returning({ id: agents.id });
      return row.id;
    });
    const row = await this.rowById(id);
    await this.db.transaction(async (tx) => {
      await audit(tx, { kind: 'agent', id: me.id }, { kind: 'user', id: userId }, 'agent.sub_agent_invited', { agentId: id, inviteeUserId: target.userId });
      await this.statusEvent(tx, row, 'invited', null, me.businessName ?? me.agentCode);
    });
    return this.fullView(row);
  }

  private async superAgentOf(userId: string): Promise<AgentRow> {
    const me = await this.activeAgentOf(userId);
    if (me.kind !== 'super_agent') {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Only a super-agent has a network.', [{ issue: 'not_super_agent' }]);
    }
    return me;
  }

  // --- Float -------------------------------------------------------------------

  /** `POST /agents/float/topup` — S33: from the owner's own wallet, with a step-up. */
  async topUp(userId: string, stepUp: boolean, amountRaw: unknown): Promise<ReturnType<typeof agentTxView>> {
    const me = await this.activeAgentOf(userId);
    if (!stepUp) throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you before moving money into your float.');
    const amount = toPaisa(amountRaw);
    if (amount <= 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'amount must be more than zero', [{ field: 'amount', issue: 'too_small' }]);
    const tx = await this.insertTx({ agentId: me.id, kind: 'float_topup', amountMinor: amount, createdBy: userId });
    const done = await this.postTx(tx, () =>
      engagementTemplates.floatTopUp({ topUpId: tx.id, agentId: me.id, ownerId: me.ownerUserId, amountMinor: amount }),
    );
    return agentTxView(done, me.id);
  }

  /**
   * `POST /agents/network/:subAgentId/float` — S34, down to one of your own
   * sub-agents (`distribute`) or back up from them (`recall`). Step-up either
   * way: both move money a person did not move themselves.
   */
  async transferFloat(
    userId: string,
    stepUp: boolean,
    subAgentId: string,
    input: { amount?: unknown; direction?: unknown },
  ): Promise<ReturnType<typeof agentTxView>> {
    const me = await this.superAgentOf(userId);
    if (!stepUp) throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you before moving float.');
    const sub = await this.rowById(subAgentId);
    if (sub.parentAgentId !== me.id) throw new DomainError(ErrorCode.NOT_FOUND, 'Agent not found');
    if (sub.status !== 'approved') {
      throw new DomainError(ErrorCode.CONFLICT, 'Float can only move to or from an approved, active sub-agent.', [{ issue: `agent_${sub.status}` }]);
    }
    const direction = input.direction;
    if (direction !== 'distribute' && direction !== 'recall') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'direction must be distribute or recall', [{ field: 'direction', issue: 'malformed' }]);
    }
    const amount = toPaisa(input.amount);
    if (amount <= 0n) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'amount must be more than zero', [{ field: 'amount', issue: 'too_small' }]);
    const kind: AgentTxKind = direction === 'distribute' ? 'float_distribute' : 'float_recall';
    const tx = await this.insertTx({ agentId: me.id, kind, amountMinor: amount, counterpartyAgentId: sub.id, createdBy: userId });
    const done = await this.postTx(
      tx,
      () =>
        engagementTemplates.floatTransfer({
          transferId: tx.id,
          fromAgentId: direction === 'distribute' ? me.id : sub.id,
          toAgentId: direction === 'distribute' ? sub.id : me.id,
          amountMinor: amount,
        }),
      async (exec, posted) => {
        await enqueueEvent(exec, Topics.agent.floatTransferred, posted.id, {
          transferId: posted.id,
          direction,
          superAgentId: me.id,
          superAgentName: me.businessName ?? me.agentCode,
          subAgentId: sub.id,
          subAgentOwnerUserId: sub.ownerUserId,
          asset: AGENT_ASSET,
          amount: toRupees(amount),
          entryId: posted.entryId!,
        });
      },
    );
    return agentTxView(done, me.id);
  }

  /** `GET /agents/transactions` — an agent's own money, newest first, including float a super-agent moved. */
  async transactions(userId: string, q: { kind?: string; status?: string; limit?: string; cursor?: string }) {
    const me = await this.rowOfOwner(userId);
    if (!me || !['approved', 'suspended'].includes(me.status)) {
      throw new DomainError(ErrorCode.NOT_FOUND, 'You are not an agent yet.', [{ issue: 'not_an_agent' }]);
    }
    return this.transactionsOf(me.id, q);
  }

  async transactionsOf(agentId: string, q: { kind?: string; status?: string; limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const kinds = q.kind ? q.kind.split(',').filter(Boolean) : [];
    const rows = await this.db
      .select()
      .from(agentTransactions)
      .where(
        where(
          or(eq(agentTransactions.agentId, agentId), eq(agentTransactions.counterpartyAgentId, agentId)),
          kinds.length ? inArray(agentTransactions.kind, kinds as AgentTxKind[]) : undefined,
          q.status ? eq(agentTransactions.status, q.status as AgentTxRow['status']) : undefined,
          keysetWhere(agentTransactions.createdAt, agentTransactions.id, q.cursor),
        ),
      )
      .orderBy(...keysetOrder(agentTransactions.createdAt, agentTransactions.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    return { data: page.data.map((r) => agentTxView(r, agentId)), meta: page.meta };
  }

  // --- The money-operation shape ------------------------------------------------

  async insertTx(values: {
    agentId: string;
    kind: AgentTxKind;
    amountMinor: bigint;
    createdBy: string;
    counterpartyAgentId?: string;
    customerUserId?: string;
    feeMinor?: bigint;
    commissionMinor?: bigint;
    superAgentId?: string | null;
    superCommissionMinor?: bigint;
    status?: AgentTxRow['status'];
  }): Promise<AgentTxRow> {
    const [row] = await this.db
      .insert(agentTransactions)
      .values({
        agentId: values.agentId,
        kind: values.kind,
        status: values.status ?? 'pending',
        amountMinor: values.amountMinor.toString(),
        feeMinor: (values.feeMinor ?? 0n).toString(),
        commissionMinor: (values.commissionMinor ?? 0n).toString(),
        superAgentId: values.superAgentId ?? null,
        superCommissionMinor: (values.superCommissionMinor ?? 0n).toString(),
        counterpartyAgentId: values.counterpartyAgentId ?? null,
        customerUserId: values.customerUserId ?? null,
        createdBy: values.createdBy,
      })
      .returning();
    return row;
  }

  /**
   * Posts a pending row's entry and records the outcome. `after` runs in the
   * transaction that marks it posted — its event commits with it or not at all.
   */
  async postTx(
    tx: AgentTxRow,
    entry: () => LedgerEntryInput,
    after?: (exec: Executor, posted: AgentTxRow) => Promise<void>,
  ): Promise<AgentTxRow> {
    let entryId: string;
    try {
      entryId = (await this.money.postEntry(entry())).entryId;
    } catch (e) {
      if (e instanceof DomainError && (e.code === ErrorCode.INSUFFICIENT_FUNDS || e.code === ErrorCode.VALIDATION_ERROR)) {
        await this.db
          .update(agentTransactions)
          .set({ status: 'failed', failureCode: e.code, failureMessage: e.message.slice(0, 300), completedAt: new Date() })
          .where(and(eq(agentTransactions.id, tx.id), inArray(agentTransactions.status, ['pending', 'awaiting_otp'])));
        this.metrics?.agentOperations.inc({ kind: tx.kind, outcome: 'refused' });
        throw new DomainError(
          e.code,
          e.code === ErrorCode.INSUFFICIENT_FUNDS ? insufficientMessage(tx.kind) : e.message,
          [{ issue: e.code === ErrorCode.INSUFFICIENT_FUNDS ? 'insufficient_funds' : 'rejected' }],
        );
      }
      // An outage: the row stays pending and the job finishes it with the same key.
      this.metrics?.agentOperations.inc({ kind: tx.kind, outcome: 'deferred' });
      throw e;
    }
    const posted = await this.db.transaction(async (exec) => {
      const [row] = await exec
        .update(agentTransactions)
        .set({ status: 'posted', entryId, completedAt: new Date() })
        .where(and(eq(agentTransactions.id, tx.id), inArray(agentTransactions.status, ['pending', 'awaiting_otp'])))
        .returning();
      // Already posted by the job between our post and this update: same entry, nothing more to do.
      if (!row) {
        const [again] = await exec.select().from(agentTransactions).where(eq(agentTransactions.id, tx.id)).limit(1);
        return { row: again, fresh: false };
      }
      if (after) await after(exec, row);
      await audit(exec, { kind: 'agent', id: tx.agentId }, { kind: 'user', id: tx.createdBy }, `agent.${tx.kind}`, {
        agentTxId: tx.id,
        amount: toRupees(tx.amountMinor),
        entryId,
      });
      return { row, fresh: true };
    });
    if (posted.fresh) this.metrics?.agentOperations.inc({ kind: tx.kind, outcome: 'posted' });
    return posted.row;
  }

  /**
   * The job's half of the shape: rows left `pending` by an outage are posted
   * again with their own key. The ledger answers a replay with the entry it
   * already wrote, so this completes the ones that did post and finishes the
   * ones that did not.
   */
  async reconcile(now = new Date(), rebuild: (row: AgentTxRow) => Promise<LedgerEntryInput | null>): Promise<number> {
    const stale = await this.db
      .select()
      .from(agentTransactions)
      .where(and(eq(agentTransactions.status, 'pending'), lt(agentTransactions.createdAt, new Date(now.getTime() - RECONCILE_AFTER_MS))))
      .orderBy(agentTransactions.createdAt)
      .limit(50);
    let done = 0;
    for (const row of stale) {
      const entry = await rebuild(row);
      if (!entry) continue;
      try {
        await this.postTx(row, () => entry, (exec, posted) => this.afterReconciled(exec, posted));
        done++;
      } catch (e) {
        if (!(e instanceof DomainError)) this.logger.warn(`agent tx ${row.id} still pending: ${(e as Error).message}`);
      }
    }
    return done;
  }

  /** The entry each operation posts, rebuilt from its row alone — for the job. */
  async rebuildEntry(row: AgentTxRow): Promise<LedgerEntryInput | null> {
    const amount = BigInt(row.amountMinor);
    if (row.kind === 'float_topup') {
      const agent = await this.rowById(row.agentId);
      return engagementTemplates.floatTopUp({ topUpId: row.id, agentId: row.agentId, ownerId: agent.ownerUserId, amountMinor: amount });
    }
    if ((row.kind === 'float_distribute' || row.kind === 'float_recall') && row.counterpartyAgentId) {
      const down = row.kind === 'float_distribute';
      return engagementTemplates.floatTransfer({
        transferId: row.id,
        fromAgentId: down ? row.agentId : row.counterpartyAgentId,
        toAgentId: down ? row.counterpartyAgentId : row.agentId,
        amountMinor: amount,
      });
    }
    // P7.2. A cash row is only ever `pending` after the customer's code matched
    // and — for a cash-out — payments accepted it against their limits, so
    // re-posting it here never skips either check.
    if (row.kind === 'cash_in' && row.customerUserId) {
      return engagementTemplates.cashIn({
        agentTxId: row.id,
        agentId: row.agentId,
        customerId: row.customerUserId,
        amountMinor: amount,
        commissionMinor: BigInt(row.commissionMinor),
      });
    }
    if (row.kind === 'cash_out' && row.customerUserId) {
      return engagementTemplates.cashOut({
        agentTxId: row.id,
        agentId: row.agentId,
        customerId: row.customerUserId,
        amountMinor: amount,
        feeMinor: BigInt(row.feeMinor),
        agentShareMinor: BigInt(row.commissionMinor),
        ...(row.superAgentId ? { superAgent: { agentId: row.superAgentId, shareMinor: BigInt(row.superCommissionMinor) } } : {}),
      });
    }
    if (row.kind === 'settlement') {
      const agent = await this.rowById(row.agentId);
      const commission = BigInt(row.commissionMinor);
      return engagementTemplates.settle({
        settlementId: row.id,
        agentId: row.agentId,
        ownerId: agent.ownerUserId,
        commissionMinor: commission,
        floatMinor: amount - commission,
      });
    }
    return null;
  }

  /** Events a reconciled row owes — the same as the request path would have written. */
  private async afterReconciled(exec: Executor, posted: AgentTxRow): Promise<void> {
    if (posted.kind === 'cash_in' || posted.kind === 'cash_out') {
      await enqueueCashCompleted(exec, await this.rowById(posted.agentId), posted);
      return;
    }
    if (posted.kind === 'settlement') {
      await enqueueSettled(exec, await this.rowById(posted.agentId), posted);
      return;
    }
    if ((posted.kind === 'float_distribute' || posted.kind === 'float_recall') && posted.counterpartyAgentId) {
      const [me, sub] = await Promise.all([this.rowById(posted.agentId), this.rowById(posted.counterpartyAgentId)]);
      await enqueueEvent(exec, Topics.agent.floatTransferred, posted.id, {
        transferId: posted.id,
        direction: posted.kind === 'float_distribute' ? 'distribute' : 'recall',
        superAgentId: me.id,
        superAgentName: me.businessName ?? me.agentCode,
        subAgentId: sub.id,
        subAgentOwnerUserId: sub.ownerUserId,
        asset: AGENT_ASSET,
        amount: toRupees(posted.amountMinor),
        entryId: posted.entryId!,
      });
    }
  }

  /** Refreshes the float-health gauges (M07 §9). */
  async refreshGauges(): Promise<void> {
    if (!this.metrics) return;
    const counts = (await this.db.execute(sql`SELECT status, count(*)::int AS n FROM engagement.agents GROUP BY status`)) as unknown as Array<{
      status: string;
      n: number;
    }>;
    for (const s of ['invited', 'draft', 'pending', 'approved', 'rejected', 'suspended']) {
      this.metrics.agents.set({ status: s }, counts.find((c) => c.status === s)?.n ?? 0);
    }
    const approved = await this.db.select({ id: agents.id }).from(agents).where(and(eq(agents.status, 'approved'), isNotNull(agents.kind))).limit(500);
    let total = 0n;
    let low = 0;
    for (const a of approved) {
      try {
        const f = await this.money.balance(coa.agent(a.id, AGENT_ASSET, 'FLOAT').code);
        total += f;
        if (f < LOW_FLOAT_MINOR) low++;
      } catch {
        return;
      }
    }
    this.metrics.agentsLowFloat.set(low);
    this.metrics.agentFloatTotalRupees.set(Number(total) / 100);
  }

  /** A fresh `FA` + six digits, retried on the rare collision. */
  private async withFreshCode<T>(insert: (code: string) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return await insert(`FA${randomDigits(6)}`);
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        if (violatedConstraint(e) === 'agents_owner_uq') {
          throw new DomainError(ErrorCode.CONFLICT, 'There is already an agent account or application for this person.', [{ issue: 'already_agent' }]);
        }
      }
    }
    throw new DomainError(ErrorCode.SERVICE_UNAVAILABLE, 'Could not allocate an agent code. Try again.');
  }

  /** For the jobs. */
  get systemActor(): Actor {
    return SYSTEM;
  }
}

/** The name of the constraint a unique violation hit, however the driver wrapped it. */
function violatedConstraint(e: unknown): string | undefined {
  const err = e as { constraint_name?: string; message?: string; cause?: { constraint_name?: string; message?: string } };
  const named = err.constraint_name ?? err.cause?.constraint_name;
  if (named) return named;
  const text = `${err.message ?? ''} ${err.cause?.message ?? ''}`;
  return /agents_owner_uq/.test(text) ? 'agents_owner_uq' : undefined;
}

function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
}

function kindOf(raw: unknown, field: string): AgentKind | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string' && (AGENT_KINDS as readonly string[]).includes(raw)) return raw as AgentKind;
  throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be agent or super_agent`, [{ field, issue: 'malformed' }]);
}

/** A Pakistani mobile number, normalised to `+92XXXXXXXXXX`. */
export function phone(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new DomainError(ErrorCode.VALIDATION_ERROR, 'phone must be text', [{ field: 'phone', issue: 'malformed' }]);
  const digits = raw.replace(/[\s-]/g, '');
  const m = /^(?:\+92|0092|0)?(3\d{9})$/.exec(digits);
  if (!m) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'phone must be a Pakistani mobile number, like 0300 1234567', [{ field: 'phone', issue: 'malformed' }]);
  }
  return `+92${m[1]}`;
}

function statusRefusal(status: AgentStatus): string {
  switch (status) {
    case 'pending':
      return 'Your application is waiting for review and cannot be changed now.';
    case 'approved':
      return 'You are already an approved agent.';
    case 'suspended':
      return 'Your agent account is suspended.';
    default:
      return 'Your application cannot be changed now.';
  }
}

function insufficientMessage(kind: AgentTxKind): string {
  switch (kind) {
    case 'float_topup':
      return 'There is not enough PKR in your wallet for this top-up.';
    case 'float_distribute':
      return 'There is not enough float to give your sub-agent this much.';
    case 'float_recall':
      return 'Your sub-agent does not have that much float.';
    case 'cash_in':
      return 'Your float is too low for this cash-in. Top it up first.';
    case 'cash_out':
      return 'The customer does not have enough in their wallet for this cash-out and its fee.';
    default:
      return 'There is not enough to cover this.';
  }
}
