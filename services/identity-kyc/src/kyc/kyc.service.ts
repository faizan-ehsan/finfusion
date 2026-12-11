import {
  Injectable,
  Inject,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { PiiCipher } from '../crypto/pii.js';
import { DB, type KycDb } from '../db/db.module.js';
import { kycCases, kycDocuments, kycDecisions, users } from '../db/schema.js';
import {
  OcrGateway,
  LivenessGateway,
  SanctionsGateway,
  RiskGateway,
} from '../gateways/gateways.js';
import { EventPublisher } from '../events/event.publisher.js';
import { TIER_LIMITS, type Tier } from './tier.js';
import { loadKycEnv } from '../config/env.js';

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);
  private readonly env = loadKycEnv();

  constructor(
    @Inject(DB) private readonly handle: KycDb,
    private readonly ocr: OcrGateway,
    private readonly liveness: LivenessGateway,
    private readonly sanctions: SanctionsGateway,
    private readonly risk: RiskGateway,
    private readonly events: EventPublisher,
    private readonly pii: PiiCipher,
  ) {}

  /**
   * Documents uploaded before the Phase 0–7 audit hold their OCR fields in
   * plain JSON. Sealed once, in batches, at start-up; a sealed row is skipped,
   * so running it twice changes nothing.
   */
  async sealLegacyExtracted(batch = 200): Promise<number> {
    let sealed = 0;
    for (;;) {
      const rows = await this.db
        .select({ id: kycDocuments.id, extracted: kycDocuments.extracted })
        .from(kycDocuments)
        .where(sql`${kycDocuments.extracted} IS NOT NULL AND NOT (${kycDocuments.extracted} ? 'enc')`)
        .limit(batch);
      if (rows.length === 0) return sealed;
      for (const r of rows) {
        await this.db
          .update(kycDocuments)
          .set({ extracted: this.pii.seal(r.extracted as Record<string, unknown>) })
          .where(eq(kycDocuments.id, r.id));
        sealed++;
      }
    }
  }

  private get db() {
    return this.handle.db;
  }

  /**
   * Start (or return the open) KYC case for a target tier.
   *
   * The open draft is matched on **type** and on having **no subject**. It used
   * to match any draft the user had, so a user halfway through a personal case
   * who asked for a business one was handed the personal case back — and, since
   * M06, would have been handed a *merchant's* case, whose approval does not
   * change their tier at all.
   */
  async startCase(userId: string, targetTier: Tier, type: 'personal' | 'business') {
    const [open] = await this.db
      .select()
      .from(kycCases)
      .where(
        and(
          eq(kycCases.userId, userId),
          eq(kycCases.status, 'draft'),
          eq(kycCases.type, type),
          isNull(kycCases.subjectRef),
        ),
      )
      .orderBy(desc(kycCases.createdAt))
      .limit(1);
    if (open) return this.caseView(open.id);

    const [created] = await this.db
      .insert(kycCases)
      .values({ userId, targetTier, type })
      .returning({ id: kycCases.id });
    return this.caseView(created.id);
  }

  /** Upload (simulated) a document; runs OCR-sim extraction. */
  async addDocument(userId: string, caseId: string, docType: string, storageKey: string) {
    const kase = await this.ownedCase(userId, caseId);
    if (!['draft', 'more_info'].includes(kase.status)) {
      throw new BadRequestException('Documents can only be added to an open case');
    }
    const extracted = await this.ocr.extract(docType, storageKey);

    // Supersede any earlier upload of this document type on this case.
    // Without it, one blurry scan would sit on the case forever and `submit`
    // would keep refusing — while telling the user to re-upload, which is
    // exactly what they had just done.
    await this.db
      .update(kycDocuments)
      .set({ supersededAt: new Date() })
      .where(
        and(
          eq(kycDocuments.caseId, caseId),
          eq(kycDocuments.docType, docType),
          isNull(kycDocuments.supersededAt),
        ),
      );

    // Name, document number and date of birth are sealed before they are
    // stored; the applicant gets them back in the clear to confirm (web #12).
    await this.db.insert(kycDocuments).values({
      caseId,
      docType,
      storageKey,
      extracted: this.pii.seal({ ...extracted }),
      qualityOk: extracted.qualityOk,
    });
    return { docType, qualityOk: extracted.qualityOk, extracted };
  }

  /** Run the (simulated) liveness selfie check. */
  async livenessCheck(userId: string, caseId: string, selfieKey: string) {
    const kase = await this.ownedCase(userId, caseId);
    const result = await this.liveness.check(selfieKey);
    await this.db
      .update(kycCases)
      .set({ livenessPassed: result.passed, updatedAt: new Date() })
      .where(eq(kycCases.id, kase.id));
    return result;
  }

  /** Submit the case: validate requirements, screen, score, and decide. */
  async submit(userId: string, caseId: string) {
    const kase = await this.ownedCase(userId, caseId);
    const limits = TIER_LIMITS[kase.targetTier as Tier];
    if (!limits) throw new BadRequestException('Invalid target tier');

    // Only current documents count — superseded uploads are history, not
    // grounds for refusing the case.
    const docs = await this.db
      .select()
      .from(kycDocuments)
      .where(and(eq(kycDocuments.caseId, caseId), isNull(kycDocuments.supersededAt)));

    // Every required type, not "at least one document". The old check passed a
    // business case holding only a director's ID — two of its three required
    // documents missing — straight into the review queue. Every client in the
    // repo already uploads exactly what its tier requires, which is what made
    // tightening this safe rather than a behaviour change for them.
    const present = new Set(docs.map((d) => d.docType));
    const missing = limits.requiredDocuments.filter((t) => !present.has(t));
    if (missing.length > 0) {
      throw new BadRequestException(`Required documents are missing: ${missing.join(', ')}`);
    }
    if (!['draft', 'more_info'].includes(kase.status)) {
      // Submitting an approved case used to re-run screening and put it back
      // `in_review` — an approved customer could un-approve themselves.
      throw new BadRequestException('Only a draft case, or one asked for more information, can be submitted');
    }
    if (docs.some((d) => !d.qualityOk)) {
      throw new BadRequestException('One or more documents failed quality checks — re-upload');
    }
    if (limits.requiresLiveness && !kase.livenessPassed) {
      throw new BadRequestException('Liveness check is required');
    }

    // Screening + risk scoring.
    const primary = this.pii.open<{ fullName?: string; documentNumber?: string }>(docs[0]?.extracted);
    const screening = await this.sanctions.screen(
      primary?.fullName ?? 'Unknown',
      primary?.documentNumber ?? caseId,
    );
    const riskScore = await this.risk.score({
      sanctionsHit: screening.hit,
      targetTier: kase.targetTier,
    });

    await this.db
      .update(kycCases)
      .set({
        status: 'in_review',
        sanctionsHit: screening.hit,
        riskScore,
        submittedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(kycCases.id, caseId));

    // Sandbox auto-decision: sanctions hit → stays for review; low-risk tier1 → auto-approve.
    if (screening.hit) {
      this.logger.warn(`kyc ${caseId} flagged (${screening.matchedList}) — routed to review`);
      return this.caseView(caseId);
    }
    if (kase.targetTier === 'tier1' && this.env.AUTO_APPROVE_TIER1 && !limits.requiresReview) {
      await this.decide(caseId, 'approve', 'auto-approved (sandbox tier1)', 'system');
    }
    return this.caseView(caseId);
  }

  // --- Admin review -------------------------------------------------------
  /**
   * Cases waiting for a reviewer, oldest wait first, each with how long it has
   * waited and whether that is past the review deadline (admin #9 "SLA aging").
   * It was newest first, which put the most overdue case at the bottom.
   */
  async reviewQueue(now = new Date()) {
    const rows = await this.db
      .select()
      .from(kycCases)
      .where(eq(kycCases.status, 'in_review'))
      .orderBy(asc(kycCases.submittedAt));
    const slaMs = this.env.KYC_REVIEW_SLA_HOURS * 3_600_000;
    return rows.map((r) => {
      const waitedMs = r.submittedAt ? now.getTime() - r.submittedAt.getTime() : 0;
      return {
        ...r,
        waitingHours: Math.floor(waitedMs / 3_600_000),
        slaHours: this.env.KYC_REVIEW_SLA_HOURS,
        overdue: waitedMs > slaMs,
      };
    });
  }

  /**
   * Who may review (until M13's RBAC): anyone on `PLATFORM_REVIEWER_IDS` when
   * it is set — and never the person the case is about, even in development.
   * Before the Phase 0–7 audit the admin routes asked only for a signed-in
   * account, so anyone could approve their own identity to Tier 2.
   */
  assertReviewer(reviewerId: string, subjectUserId?: string): void {
    const allowed = this.env.PLATFORM_REVIEWER_IDS;
    if (allowed.length > 0 && !allowed.includes(reviewerId)) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'Only a FinFusion reviewer can do this.', [{ issue: 'not_a_reviewer' }]);
    }
    if (subjectUserId && subjectUserId === reviewerId) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'You cannot review your own verification.', [{ issue: 'own_case' }]);
    }
  }

  /** A reviewer's decision — the reviewer checked first. */
  async reviewerDecide(
    reviewerId: string,
    caseId: string,
    decision: 'approve' | 'reject' | 'more_info',
    reason: string,
  ) {
    const [kase] = await this.db.select().from(kycCases).where(eq(kycCases.id, caseId)).limit(1);
    if (!kase) throw new NotFoundException('Case not found');
    this.assertReviewer(reviewerId, kase.userId);
    return this.decide(caseId, decision, reason, reviewerId);
  }

  /** A case for a reviewer to read — with what OCR extracted, opened, which the review screen compares. */
  async reviewerCaseView(reviewerId: string, caseId: string) {
    const [kase] = await this.db.select().from(kycCases).where(eq(kycCases.id, caseId)).limit(1);
    if (!kase) throw new NotFoundException('Case not found');
    this.assertReviewer(reviewerId, kase.userId);
    const view = await this.caseView(caseId);
    const docs = await this.db
      .select({ docType: kycDocuments.docType, extracted: kycDocuments.extracted })
      .from(kycDocuments)
      .where(and(eq(kycDocuments.caseId, caseId), isNull(kycDocuments.supersededAt)));
    return {
      ...view,
      extracted: docs.map((d) => ({ docType: d.docType, fields: this.pii.open(d.extracted) })),
    };
  }

  /**
   * A case for its owner. Anyone else is told it does not exist (no IDOR, M01 §10).
   *
   * With what was read from the owner's own documents: web #12 / mobile #11
   * ("confirm extracted vs entered data") shows the person what the document
   * scan produced before they submit. It is their own data, and the same
   * fields a reviewer sees — sealed at rest, opened only for these two.
   */
  async ownCaseView(userId: string, caseId: string) {
    await this.ownedCase(userId, caseId);
    const view = await this.caseView(caseId);
    const docs = await this.db
      .select({ docType: kycDocuments.docType, extracted: kycDocuments.extracted })
      .from(kycDocuments)
      .where(and(eq(kycDocuments.caseId, caseId), isNull(kycDocuments.supersededAt)));
    return {
      ...view,
      extracted: docs.map((d) => ({ docType: d.docType, fields: this.pii.open(d.extracted) })),
    };
  }

  async decide(
    caseId: string,
    decision: 'approve' | 'reject' | 'more_info',
    reason: string,
    reviewer: string,
  ) {
    const [kase] = await this.db.select().from(kycCases).where(eq(kycCases.id, caseId)).limit(1);
    if (!kase) throw new NotFoundException('Case not found');
    // A decision is an answer to a submission. Deciding a draft approved a case
    // nobody had finished; deciding twice overwrote the first reviewer's reason
    // and, for a personal case, re-ran the tier change and demo funding.
    if (kase.status !== 'in_review') {
      throw new BadRequestException(`This case is ${kase.status}; only a case in review can be decided`);
    }

    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'more_info';
    await this.db
      .update(kycCases)
      .set({ status, reason, decidedAt: new Date(), decidedBy: reviewer, updatedAt: new Date() })
      .where(eq(kycCases.id, caseId));
    await this.db.insert(kycDecisions).values({ caseId, decision, reason, reviewer });

    if (decision === 'approve' && kase.subjectRef) {
      // A merchant's case (M06). The *business* is verified; its owner's
      // personal tier and wallet limits are untouched, and there is no demo
      // funding — the merchant service reads the decision and enables live mode.
      this.logger.log(`kyb approved: merchant ${kase.subjectRef} (case ${caseId})`);
    } else if (decision === 'approve') {
      await this.db
        .update(users)
        .set({ tier: kase.targetTier })
        .where(eq(users.id, kase.userId));
      await this.events.kycApproved(kase.userId, kase.targetTier, caseId);
      this.logger.log(`kyc approved: user ${kase.userId} → ${kase.targetTier}`);
      void this.triggerDemoFunding(kase.userId);
    } else if (decision === 'reject') {
      await this.events.kycRejected(kase.userId, caseId, reason);
    }
    return this.caseView(caseId);
  }

  /**
   * Sandbox demo funding (Money Core S1) — fire-and-forget with one retry.
   * The money endpoint is idempotent per user+asset, so double-calls are safe.
   */
  private async triggerDemoFunding(userId: string): Promise<void> {
    const url = `${this.env.MONEY_SERVICE_URL}/api/v1/internal/funding/demo`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-internal-key': this.env.INTERNAL_API_KEY,
          },
          body: JSON.stringify({ userId }),
        });
        if (res.ok) {
          this.logger.log(`demo funding triggered for ${userId}`);
          return;
        }
        this.logger.warn(`demo funding HTTP ${res.status} (attempt ${attempt})`);
      } catch (e) {
        this.logger.warn(`demo funding call failed (attempt ${attempt}): ${String(e)}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // --- KYB for merchants (M06) ---------------------------------------------
  //
  // Called by the merchant service over `/internal/kyb/*`, never by a client:
  // the merchant service decides *who* may act for a business (its owner, or an
  // admin acting in the owner's name) and this service decides whether the
  // business is verified. The case always belongs to the owner's user id.

  /**
   * The merchant's open case, or a new draft.
   *
   * A rejected case is history, so a merchant re-applying gets a fresh case; an
   * approved one is returned as-is. The business name is refreshed on an open
   * case so the admin queue never shows a name the owner has since corrected.
   */
  async merchantCase(ownerUserId: string, merchantId: string, businessName: string) {
    const latest = await this.latestMerchantCase(merchantId);
    if (latest && latest.userId !== ownerUserId) {
      throw new ForbiddenException('This business is verified under another account');
    }
    if (latest && latest.status !== 'rejected') {
      if (['draft', 'more_info'].includes(latest.status) && latest.subjectName !== businessName) {
        await this.db
          .update(kycCases)
          .set({ subjectName: businessName, updatedAt: new Date() })
          .where(eq(kycCases.id, latest.id));
      }
      return this.caseView(latest.id);
    }
    try {
      const [created] = await this.db
        .insert(kycCases)
        .values({
          userId: ownerUserId,
          type: 'business',
          targetTier: 'business',
          subjectRef: merchantId,
          subjectName: businessName,
        })
        .returning({ id: kycCases.id });
      return this.caseView(created.id);
    } catch (e) {
      // Two first uploads racing: the partial unique index lets exactly one
      // insert win, and the loser reads what the winner made.
      const again = await this.latestMerchantCase(merchantId);
      if (again && again.status !== 'rejected') return this.caseView(again.id);
      throw e;
    }
  }

  /** Adds a document to a merchant's case, refusing types the business tier does not ask for. */
  async addMerchantDocument(ownerUserId: string, caseId: string, docType: string, storageKey: string) {
    const kase = await this.ownedCase(ownerUserId, caseId);
    if (!kase.subjectRef) throw new BadRequestException('Not a merchant case');
    const required = TIER_LIMITS.business.requiredDocuments;
    if (!required.includes(docType)) {
      throw new BadRequestException(`docType must be one of: ${required.join(', ')}`);
    }
    await this.addDocument(ownerUserId, caseId, docType, storageKey);
    return this.caseView(caseId);
  }

  async submitMerchantCase(ownerUserId: string, caseId: string) {
    const kase = await this.ownedCase(ownerUserId, caseId);
    if (!kase.subjectRef) throw new BadRequestException('Not a merchant case');
    return this.submit(ownerUserId, caseId);
  }

  private async latestMerchantCase(merchantId: string) {
    const [row] = await this.db
      .select()
      .from(kycCases)
      .where(eq(kycCases.subjectRef, merchantId))
      .orderBy(desc(kycCases.createdAt))
      .limit(1);
    return row ?? null;
  }

  // --- Reads --------------------------------------------------------------
  async caseView(caseId: string) {
    const [kase] = await this.db.select().from(kycCases).where(eq(kycCases.id, caseId)).limit(1);
    if (!kase) throw new NotFoundException('Case not found');
    const limits = TIER_LIMITS[kase.targetTier as Tier];
    const documents = await this.db
      .select({
        docType: kycDocuments.docType,
        qualityOk: kycDocuments.qualityOk,
        uploadedAt: kycDocuments.uploadedAt,
      })
      .from(kycDocuments)
      .where(and(eq(kycDocuments.caseId, caseId), isNull(kycDocuments.supersededAt)))
      .orderBy(desc(kycDocuments.uploadedAt));
    return {
      id: kase.id,
      type: kase.type,
      status: kase.status,
      targetTier: kase.targetTier,
      livenessPassed: kase.livenessPassed,
      riskScore: kase.riskScore,
      reason: kase.reason,
      /** The merchant a business case verifies, when it verifies one (M06). */
      subject: kase.subjectRef ? { ref: kase.subjectRef, name: kase.subjectName } : null,
      submittedAt: kase.submittedAt,
      decidedAt: kase.decidedAt,
      /**
       * The current documents — what a reviewer is deciding on. Added in M06:
       * the review panel showed how many documents were *required* and never
       * which ones had arrived.
       */
      documents,
      requirements: limits
        ? { documents: limits.requiredDocuments, requiresLiveness: limits.requiresLiveness }
        : null,
    };
  }

  async userCases(userId: string) {
    return this.db
      .select()
      .from(kycCases)
      .where(eq(kycCases.userId, userId))
      .orderBy(desc(kycCases.createdAt));
  }

  private async ownedCase(userId: string, caseId: string) {
    const [kase] = await this.db
      .select()
      .from(kycCases)
      .where(and(eq(kycCases.id, caseId), eq(kycCases.userId, userId)))
      .limit(1);
    if (!kase) throw new ForbiddenException('Case not found for this user');
    return kase;
  }
}
