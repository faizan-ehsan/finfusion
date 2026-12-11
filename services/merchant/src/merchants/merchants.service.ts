import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { DB, type MerchantDb } from '../db/db.module.js';
import { merchantMembers, merchantUbos, merchants, type KybStatus } from '../db/schema.js';
import { MerchantAccess, type MerchantRow } from '../access/merchant-access.service.js';
import { ROLE_PERMISSIONS } from '../access/rbac.js';
import { MoneyClient } from '../clients/money.client.js';
import { KycClient, type KybCase, type KycCaseStatus } from '../clients/kyc.client.js';
import { audit, SYSTEM, type Actor } from '../audit/audit.js';
import { enqueueEvent } from '../events/outbox.js';
import { KYB_DOCUMENTS, type CreateMerchantDto, type UboDto, type UpdateMerchantDto } from './merchants.dto.js';

/** How many businesses one person may own. A guard against scripted sign-ups, not a product limit. */
export const MAX_MERCHANTS_PER_OWNER = 10;

/**
 * Fields KYB is decided on. Once a case is in review or approved they are
 * frozen: changing the legal name of a verified business is a new
 * verification, not an edit, and changing it mid-review would have a reviewer
 * approve a business that no longer matches its documents.
 */
const VERIFIED_FIELDS = ['legalName', 'businessType', 'country'] as const;
const LOCKED_KYB: readonly KybStatus[] = ['in_review', 'approved'];

/** identity-kyc's case status, as this merchant's KYB status. `pending` is unused there; read as review. */
export function kybStatusFor(caseStatus: KycCaseStatus): KybStatus {
  return caseStatus === 'pending' ? 'in_review' : caseStatus;
}

export interface KybChecklist {
  /** Business-detail fields still missing, by name. */
  details: string[];
  /** What is wrong with the declared owners, in words. Empty when fine. */
  owners: string[];
  /** Required document types not yet uploaded (or uploaded unreadable). */
  documents: string[];
  complete: boolean;
}

/**
 * What a merchant must have before KYB can be submitted. Pure, so the portal's
 * checklist and the submit guard are the same function and cannot disagree.
 */
export function kybChecklist(
  m: Pick<
    MerchantRow,
    'legalName' | 'businessType' | 'mcc' | 'supportEmail' | 'statementDescriptor' | 'website' | 'description'
  >,
  ubos: Array<Pick<UboDto, 'ownershipPct' | 'isDirector'>>,
  documents: Array<{ docType: string; qualityOk: boolean }>,
): KybChecklist {
  const details: string[] = [];
  if (!m.legalName) details.push('legalName');
  if (!m.businessType) details.push('businessType');
  if (!m.mcc) details.push('mcc');
  if (!m.supportEmail) details.push('supportEmail');
  if (!m.statementDescriptor) details.push('statementDescriptor');
  // A reviewer needs to know what the business does: a site, or a description.
  if (!m.website && !m.description) details.push('website');

  const owners: string[] = [];
  if (ubos.length === 0) owners.push('Declare at least one owner or director.');
  const total = ubos.reduce((s, u) => s + u.ownershipPct, 0);
  if (total > 100) owners.push(`Declared ownership adds up to ${total}%, more than 100%.`);
  if (ubos.length > 0 && !ubos.some((u) => u.isDirector)) owners.push('Mark at least one person as a director.');

  const good = new Set(documents.filter((d) => d.qualityOk).map((d) => d.docType));
  const missing = KYB_DOCUMENTS.filter((t) => !good.has(t));

  return {
    details,
    owners,
    documents: [...missing],
    complete: details.length === 0 && owners.length === 0 && missing.length === 0,
  };
}

@Injectable()
export class MerchantsService {
  private readonly logger = new Logger(MerchantsService.name);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly access: MerchantAccess,
    private readonly money: MoneyClient,
    private readonly kyc: KycClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Merchants ------------------------------------------------------------

  async create(userId: string, dto: CreateMerchantDto) {
    const asset = dto.defaultAsset ?? 'USD';
    await this.assertFiat(asset);

    const [{ owned }] = (await this.db
      .select({ owned: sql<number>`count(*)::int` })
      .from(merchants)
      .where(eq(merchants.ownerUserId, userId))) as Array<{ owned: number }>;
    if (owned >= MAX_MERCHANTS_PER_OWNER) {
      throw new DomainError(
        ErrorCode.LIMIT_EXCEEDED,
        `You already own ${MAX_MERCHANTS_PER_OWNER} businesses, the most one account may hold.`,
      );
    }

    const id = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(merchants)
        .values({
          ownerUserId: userId,
          displayName: dto.displayName.trim(),
          country: dto.country,
          defaultAsset: asset,
        })
        .returning({ id: merchants.id });
      await tx.insert(merchantMembers).values({ merchantId: row.id, userId, role: 'owner' });
      await audit(tx, row.id, { kind: 'user', id: userId }, 'merchant.created', row.id, {
        displayName: dto.displayName,
        country: dto.country,
      });
      return row.id;
    });
    return this.view(id, userId);
  }

  /** Every merchant the caller belongs to — the portal's merchant switcher. */
  async listMine(userId: string) {
    const rows = await this.db
      .select({ m: merchants, role: merchantMembers.role })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(eq(merchantMembers.userId, userId))
      .orderBy(asc(merchants.createdAt));
    return rows.map(({ m, role }) => ({
      id: m.id,
      displayName: m.displayName,
      country: m.country,
      defaultAsset: m.defaultAsset,
      brandColor: m.brandColor,
      status: m.status,
      kybStatus: m.kybStatus,
      liveEnabled: m.liveEnabledAt !== null,
      role,
    }));
  }

  async view(merchantId: string, userId: string) {
    const { merchant, role } = await this.access.require(merchantId, userId, 'merchant:read');
    const ubos = await this.ubos(merchantId);
    return { ...this.shape(merchant), role, permissions: ROLE_PERMISSIONS[role], ubos };
  }

  async update(merchantId: string, userId: string, dto: UpdateMerchantDto) {
    const { merchant } = await this.access.require(merchantId, userId, 'settings:write');

    if (LOCKED_KYB.includes(merchant.kybStatus)) {
      for (const field of VERIFIED_FIELDS) {
        if (dto[field] !== undefined && dto[field] !== merchant[field]) {
          throw new DomainError(
            ErrorCode.CONFLICT,
            merchant.kybStatus === 'approved'
              ? `${field} was verified. Changing it needs a new verification — contact support.`
              : `${field} is under review and cannot change until the review is decided.`,
          );
        }
      }
    }
    if (dto.defaultAsset && dto.defaultAsset !== merchant.defaultAsset) await this.assertFiat(dto.defaultAsset);

    const patch = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined));
    if (Object.keys(patch).length === 0) return this.view(merchantId, userId);

    await this.db.transaction(async (tx) => {
      await tx
        .update(merchants)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(merchants.id, merchantId));
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'merchant.updated', merchantId, {
        fields: Object.keys(patch),
      });
    });
    return this.view(merchantId, userId);
  }

  // --- Beneficial owners ------------------------------------------------------

  async setUbos(merchantId: string, userId: string, ubos: UboDto[]) {
    const { merchant } = await this.access.require(merchantId, userId, 'kyb:manage');
    if (LOCKED_KYB.includes(merchant.kybStatus)) {
      throw new DomainError(ErrorCode.CONFLICT, 'Owners cannot change while verification is in review or approved.');
    }
    const total = ubos.reduce((s, u) => s + u.ownershipPct, 0);
    if (total > 100) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Declared ownership adds up to ${total}%, more than 100%.`);
    }
    await this.db.transaction(async (tx) => {
      await tx.delete(merchantUbos).where(eq(merchantUbos.merchantId, merchantId));
      if (ubos.length > 0) {
        await tx.insert(merchantUbos).values(
          ubos.map((u) => ({
            merchantId,
            fullName: u.fullName.trim(),
            ownershipPct: u.ownershipPct,
            nationality: u.nationality,
            isDirector: u.isDirector,
          })),
        );
      }
      // Names are personal data: the audit row records the count, not who.
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'kyb.owners_set', merchantId, {
        count: ubos.length,
        totalPct: total,
      });
    });
    return this.ubos(merchantId);
  }

  private async ubos(merchantId: string) {
    const rows = await this.db
      .select()
      .from(merchantUbos)
      .where(eq(merchantUbos.merchantId, merchantId))
      .orderBy(asc(merchantUbos.createdAt));
    return rows.map((u) => ({
      id: u.id,
      fullName: u.fullName,
      ownershipPct: u.ownershipPct,
      nationality: u.nationality,
      isDirector: u.isDirector,
    }));
  }

  // --- KYB ------------------------------------------------------------------

  /**
   * The verification page: status, the checklist, and what identity-kyc has.
   * Reading it also syncs a case that is waiting on a reviewer, so an owner who
   * refreshes after a decision sees it without waiting for the next job tick.
   */
  async kyb(merchantId: string, userId: string) {
    let { merchant } = await this.access.require(merchantId, userId, 'merchant:read');
    let kase: KybCase | null = null;
    if (merchant.kybCaseId) {
      kase = await this.kyc.getCase(merchant.kybCaseId);
      if (kybStatusFor(kase.status) !== merchant.kybStatus) {
        merchant = (await this.applyCase(merchant, kase)) ?? merchant;
      }
    }
    return this.kybView(merchant, kase);
  }

  async addKybDocument(merchantId: string, userId: string, docType: string, storageKey: string) {
    const { merchant } = await this.access.require(merchantId, userId, 'kyb:manage');
    if (LOCKED_KYB.includes(merchant.kybStatus)) {
      throw new DomainError(ErrorCode.CONFLICT, 'Documents cannot change while verification is in review or approved.');
    }

    // The case belongs to the owner, whoever on the team is uploading.
    const kase = await this.kyc.openCase(
      merchant.ownerUserId,
      merchantId,
      merchant.legalName ?? merchant.displayName,
    );
    if (kase.id !== merchant.kybCaseId || kybStatusFor(kase.status) !== merchant.kybStatus) {
      const status = kybStatusFor(kase.status);
      await this.db
        .update(merchants)
        .set({
          kybCaseId: kase.id,
          kybStatus: status,
          // A fresh draft after a rejection starts clean; a `more_info` case
          // keeps the reviewer's question, which is what the owner is answering.
          ...(status === 'draft' ? { kybReason: null, kybDecidedAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(merchants.id, merchantId));
    }

    const updated = await this.kyc.addDocument(kase.id, merchant.ownerUserId, docType, storageKey);
    await audit(this.db, merchantId, { kind: 'user', id: userId }, 'kyb.document_added', kase.id, { docType });
    const fresh = await this.row(merchantId);
    return this.kybView(fresh, updated);
  }

  async submitKyb(merchantId: string, userId: string) {
    const { merchant } = await this.access.require(merchantId, userId, 'kyb:manage');
    if (!['draft', 'more_info'].includes(merchant.kybStatus) || !merchant.kybCaseId) {
      throw new DomainError(
        ErrorCode.CONFLICT,
        merchant.kybStatus === 'not_started' || merchant.kybStatus === 'rejected'
          ? 'Upload your business documents first.'
          : `Verification is already ${merchant.kybStatus.replace('_', ' ')}.`,
      );
    }
    const kase = await this.kyc.getCase(merchant.kybCaseId);
    const checklist = kybChecklist(merchant, await this.ubos(merchantId), kase.documents);
    if (!checklist.complete) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Verification is not ready to submit', [
        ...checklist.details.map((f) => ({ field: f, issue: 'required' })),
        ...checklist.owners.map((issue) => ({ field: 'ubos', issue })),
        ...checklist.documents.map((d) => ({ field: `documents.${d}`, issue: 'missing' })),
      ]);
    }

    const submitted = await this.kyc.submit(kase.id, merchant.ownerUserId);
    await this.db.transaction(async (tx) => {
      await tx
        .update(merchants)
        .set({
          kybStatus: kybStatusFor(submitted.status),
          kybSubmittedAt: new Date(),
          kybReason: null,
          updatedAt: new Date(),
        })
        .where(eq(merchants.id, merchantId));
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'kyb.submitted', kase.id);
    });
    return this.kybView(await this.row(merchantId), submitted);
  }

  /**
   * Brings one merchant up to date with its case. Called by the sync job and by
   * `kyb()`; both may run at once, so the write is **conditional on the status
   * it read** and the events are emitted only by the writer that wins. Two
   * `merchant.onboarded` events for one approval would be two "you're live!"
   * notifications and two webhooks.
   *
   * Returns the updated row, or null when nothing changed (or another writer
   * got there first).
   */
  async applyCase(merchant: MerchantRow, kase: KybCase, actor: Actor = SYSTEM): Promise<MerchantRow | null> {
    const next = kybStatusFor(kase.status);
    if (next === merchant.kybStatus) return null;

    const decided = next === 'approved' || next === 'rejected' || next === 'more_info';
    const reason = next === 'rejected' || next === 'more_info' ? (kase.reason ?? 'No reason given') : null;

    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(merchants)
        .set({
          kybStatus: next,
          kybReason: reason,
          ...(decided ? { kybDecidedAt: kase.decidedAt ? new Date(kase.decidedAt) : new Date() } : {}),
          ...(next === 'approved' && !merchant.liveEnabledAt ? { liveEnabledAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(merchants.id, merchant.id), eq(merchants.kybStatus, merchant.kybStatus)))
        .returning();
      if (!row) return null;

      await audit(tx, merchant.id, actor, `kyb.${next}`, kase.id, reason ? { reason } : {});
      if (next === 'approved') {
        await enqueueEvent(tx, Topics.merchant.onboarded, merchant.id, {
          merchantId: merchant.id,
          ownerUserId: merchant.ownerUserId,
          businessName: merchant.displayName,
          country: merchant.country,
          kybCaseId: kase.id,
        });
      } else if (next === 'rejected' || next === 'more_info') {
        await enqueueEvent(tx, Topics.merchant.kybActionRequired, merchant.id, {
          merchantId: merchant.id,
          ownerUserId: merchant.ownerUserId,
          businessName: merchant.displayName,
          kybCaseId: kase.id,
          status: next,
          reason: reason!,
        });
      }
      this.logger.log(`merchant ${merchant.id} KYB ${merchant.kybStatus} → ${next}`);
      return row;
    });
  }

  /**
   * Merchants waiting on a reviewer, **least recently checked first** — the
   * sync job's batch — and marked as checked now.
   *
   * Not oldest-submitted first: a merchant whose case cannot be read would then
   * head the queue on every tick, and a batch-full of them would starve every
   * merchant behind it. Stamping the batch moves each one to the back whether
   * its check succeeds or not.
   */
  async awaitingDecision(limit: number): Promise<MerchantRow[]> {
    const batch = await this.db
      .select()
      .from(merchants)
      .where(inArray(merchants.kybStatus, ['in_review', 'more_info']))
      .orderBy(sql`${merchants.kybSyncedAt} ASC NULLS FIRST`)
      .limit(limit);
    if (batch.length > 0) {
      await this.db
        .update(merchants)
        .set({ kybSyncedAt: new Date() })
        .where(inArray(merchants.id, batch.map((m) => m.id)));
    }
    return batch;
  }

  /**
   * The verification page's whole model. The checklist is computed here, by the
   * same `kybChecklist` the submit guard uses, so the page can never show "ready"
   * for something `submitKyb` will refuse.
   */
  private async kybView(merchant: MerchantRow, kase: KybCase | null) {
    const documents = kase?.documents ?? [];
    const ubos = await this.ubos(merchant.id);
    return {
      status: merchant.kybStatus,
      reason: merchant.kybReason,
      caseId: merchant.kybCaseId,
      submittedAt: merchant.kybSubmittedAt,
      decidedAt: merchant.kybDecidedAt,
      liveEnabled: merchant.liveEnabledAt !== null,
      requiredDocuments: KYB_DOCUMENTS,
      documents,
      ubos,
      checklist: kybChecklist(merchant, ubos, documents),
    };
  }

  // --- Helpers ----------------------------------------------------------------

  private async row(merchantId: string): Promise<MerchantRow> {
    const [row] = await this.db.select().from(merchants).where(eq(merchants.id, merchantId)).limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Merchant not found');
    return row;
  }

  private async assertFiat(asset: string): Promise<void> {
    const fiat = await this.money.fiatAssets();
    if (!fiat.includes(asset)) {
      throw new DomainError(
        ErrorCode.VALIDATION_ERROR,
        `${asset} is not a fiat currency this platform supports (${fiat.join(', ')})`,
      );
    }
  }

  shape(m: MerchantRow) {
    return {
      id: m.id,
      displayName: m.displayName,
      legalName: m.legalName,
      businessType: m.businessType,
      country: m.country,
      mcc: m.mcc,
      website: m.website,
      description: m.description,
      supportEmail: m.supportEmail,
      supportPhone: m.supportPhone,
      statementDescriptor: m.statementDescriptor,
      defaultAsset: m.defaultAsset,
      brandColor: m.brandColor,
      vatNumber: m.vatNumber,
      status: m.status,
      kyb: {
        status: m.kybStatus,
        reason: m.kybReason,
        submittedAt: m.kybSubmittedAt,
        decidedAt: m.kybDecidedAt,
      },
      liveEnabled: m.liveEnabledAt !== null,
      liveEnabledAt: m.liveEnabledAt,
      createdAt: m.createdAt,
    };
  }
}
