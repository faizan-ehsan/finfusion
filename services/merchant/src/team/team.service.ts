import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, lt, sql } from 'drizzle-orm';
import { DomainError, ErrorCode, decodeCursor, parseLimit, toPage } from '@finfusion/dto';
import { Topics } from '@finfusion/events';
import { DB, type MerchantDb } from '../db/db.module.js';
import {
  auditLog,
  merchantInvites,
  merchantMembers,
  merchants,
  notificationPrefs,
  type MemberRole,
} from '../db/schema.js';
import { MerchantAccess } from '../access/merchant-access.service.js';
import { canAssign } from '../access/rbac.js';
import { ProfileClient } from '../clients/profile.client.js';
import { audit } from '../audit/audit.js';
import { enqueueEvent } from '../events/outbox.js';
import { MERCHANT_ALERTS, prefsFor } from './notification-prefs.js';

/** How long an invitation stays open. A week: long enough for a holiday, short enough to go stale. */
export const INVITE_TTL_DAYS = 7;
/** The most people one merchant's team may hold, pending invitations included. */
export const MAX_TEAM_SIZE = 50;

type InviteRow = typeof merchantInvites.$inferSelect;

@Injectable()
export class TeamService {
  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly access: MerchantAccess,
    private readonly profiles: ProfileClient,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Members ----------------------------------------------------------------

  async members(merchantId: string, userId: string) {
    await this.access.require(merchantId, userId, 'merchant:read');
    const rows = await this.db
      .select()
      .from(merchantMembers)
      .where(eq(merchantMembers.merchantId, merchantId))
      .orderBy(asc(merchantMembers.createdAt));
    const names = await this.profiles.displayNames(rows.map((r) => r.userId));
    return rows.map((r) => ({
      userId: r.userId,
      displayName: names[r.userId] ?? 'Team member',
      role: r.role,
      since: r.createdAt,
      isYou: r.userId === userId,
    }));
  }

  async changeRole(merchantId: string, userId: string, targetUserId: string, role: MemberRole) {
    const { role: actorRole } = await this.access.require(merchantId, userId, 'team:manage');
    if (targetUserId === userId) {
      throw new DomainError(ErrorCode.FORBIDDEN, 'You cannot change your own role.');
    }
    const current = await this.member(merchantId, targetUserId);
    if (!canAssign(actorRole, role, current.role)) {
      throw new DomainError(ErrorCode.FORBIDDEN, this.whyNot(actorRole, role, current.role));
    }
    if (current.role === role) return this.members(merchantId, userId);

    await this.db.transaction(async (tx) => {
      await tx
        .update(merchantMembers)
        .set({ role, updatedAt: new Date() })
        .where(and(eq(merchantMembers.merchantId, merchantId), eq(merchantMembers.userId, targetUserId)));
      // A preference only exists within what a role may see. Stored overrides
      // for alerts the new role cannot have are dropped rather than kept dormant
      // — a later promotion should start from that role's defaults.
      await tx
        .delete(notificationPrefs)
        .where(and(eq(notificationPrefs.merchantId, merchantId), eq(notificationPrefs.userId, targetUserId)));
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'team.role_changed', targetUserId, {
        from: current.role,
        to: role,
      });
    });
    return this.members(merchantId, userId);
  }

  /** Remove a teammate — or, with your own id, leave. The owner can do neither. */
  async remove(merchantId: string, userId: string, targetUserId: string) {
    const leaving = targetUserId === userId;
    const { role: actorRole } = await this.access.require(
      merchantId,
      userId,
      leaving ? 'merchant:read' : 'team:manage',
    );
    const current = leaving ? { role: actorRole } : await this.member(merchantId, targetUserId);

    if (current.role === 'owner') {
      throw new DomainError(
        ErrorCode.FORBIDDEN,
        leaving ? 'The owner cannot leave their own business.' : 'The owner cannot be removed.',
      );
    }
    if (!leaving && !canAssign(actorRole, current.role, current.role)) {
      throw new DomainError(ErrorCode.FORBIDDEN, this.whyNot(actorRole, current.role, current.role));
    }

    await this.db.transaction(async (tx) => {
      await tx
        .delete(merchantMembers)
        .where(and(eq(merchantMembers.merchantId, merchantId), eq(merchantMembers.userId, targetUserId)));
      await audit(tx, merchantId, { kind: 'user', id: userId }, leaving ? 'team.left' : 'team.removed', targetUserId, {
        role: current.role,
      });
    });
    return { removed: targetUserId };
  }

  // --- Invitations --------------------------------------------------------------

  async invite(merchantId: string, userId: string, handle: string, role: MemberRole) {
    const { merchant, role: actorRole } = await this.access.require(merchantId, userId, 'team:manage');
    if (!canAssign(actorRole, role)) {
      throw new DomainError(ErrorCode.FORBIDDEN, this.whyNot(actorRole, role));
    }

    const invitee = await this.profiles.resolve(handle.trim());
    if (invitee.userId === userId) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'You are already on this team.');

    const [existing] = await this.db
      .select({ role: merchantMembers.role })
      .from(merchantMembers)
      .where(and(eq(merchantMembers.merchantId, merchantId), eq(merchantMembers.userId, invitee.userId)))
      .limit(1);
    if (existing) {
      throw new DomainError(ErrorCode.CONFLICT, `${invitee.displayName} is already on the team as ${existing.role}.`);
    }

    const [{ size }] = (await this.db.execute(sql`
      SELECT (SELECT count(*) FROM merchant.merchant_members WHERE merchant_id = ${merchantId})
           + (SELECT count(*) FROM merchant.merchant_invites WHERE merchant_id = ${merchantId} AND status = 'pending')
           AS size
    `)) as unknown as Array<{ size: string }>;
    if (Number(size) >= MAX_TEAM_SIZE) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, `A team can hold at most ${MAX_TEAM_SIZE} people, invitations included.`);
    }

    const names = await this.profiles.displayNames([userId]);
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000);

    try {
      const invite = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(merchantInvites)
          .values({
            merchantId,
            inviteeUserId: invitee.userId,
            inviteeLabel: handle.trim(),
            role,
            invitedBy: userId,
            expiresAt,
          })
          .returning();
        await audit(tx, merchantId, { kind: 'user', id: userId }, 'team.invited', row.id, { role });
        await enqueueEvent(tx, Topics.merchant.memberInvited, merchantId, {
          inviteId: row.id,
          merchantId,
          businessName: merchant.displayName,
          inviteeUserId: invitee.userId,
          invitedByName: names[userId] ?? merchant.displayName,
          role,
          expiresAt: expiresAt.toISOString(),
        });
        return row;
      });
      return this.shapeInvite(invite, invitee.displayName);
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new DomainError(ErrorCode.CONFLICT, `${invitee.displayName} already has a pending invitation.`);
      }
      throw e;
    }
  }

  async pendingInvites(merchantId: string, userId: string) {
    await this.access.require(merchantId, userId, 'team:manage');
    await this.expireInvites();
    const rows = await this.db
      .select()
      .from(merchantInvites)
      .where(and(eq(merchantInvites.merchantId, merchantId), eq(merchantInvites.status, 'pending')))
      .orderBy(desc(merchantInvites.createdAt));
    const names = await this.profiles.displayNames(rows.map((r) => r.inviteeUserId));
    return rows.map((r) => this.shapeInvite(r, names[r.inviteeUserId] ?? r.inviteeLabel));
  }

  async revokeInvite(merchantId: string, userId: string, inviteId: string) {
    const { role: actorRole } = await this.access.require(merchantId, userId, 'team:manage');
    const invite = await this.inviteRow(inviteId);
    if (!invite || invite.merchantId !== merchantId) throw new DomainError(ErrorCode.NOT_FOUND, 'Invitation not found');
    if (!canAssign(actorRole, invite.role)) {
      throw new DomainError(ErrorCode.FORBIDDEN, this.whyNot(actorRole, invite.role));
    }
    await this.respond(invite, 'revoked', userId);
    return { revoked: inviteId };
  }

  /** Invitations waiting for the caller, across every business. */
  async myInvites(userId: string) {
    await this.expireInvites();
    const rows = await this.db
      .select({ invite: merchantInvites, businessName: merchants.displayName, brandColor: merchants.brandColor })
      .from(merchantInvites)
      .innerJoin(merchants, eq(merchants.id, merchantInvites.merchantId))
      .where(and(eq(merchantInvites.inviteeUserId, userId), eq(merchantInvites.status, 'pending')))
      .orderBy(desc(merchantInvites.createdAt));
    const names = await this.profiles.displayNames(rows.map((r) => r.invite.invitedBy));
    return rows.map(({ invite, businessName, brandColor }) => ({
      id: invite.id,
      merchantId: invite.merchantId,
      businessName,
      brandColor,
      role: invite.role,
      invitedBy: names[invite.invitedBy] ?? 'A team member',
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
    }));
  }

  async accept(userId: string, inviteId: string) {
    const invite = await this.ownInvite(userId, inviteId);
    await this.db.transaction(async (tx) => {
      // Conditional on still being pending: accepting twice, or accepting a
      // revocation that landed a moment earlier, changes nothing.
      const [claimed] = await tx
        .update(merchantInvites)
        .set({ status: 'accepted', respondedAt: new Date() })
        .where(and(eq(merchantInvites.id, inviteId), eq(merchantInvites.status, 'pending')))
        .returning({ id: merchantInvites.id });
      if (!claimed) throw new DomainError(ErrorCode.CONFLICT, 'This invitation is no longer open.');
      await tx
        .insert(merchantMembers)
        .values({ merchantId: invite.merchantId, userId, role: invite.role, invitedBy: invite.invitedBy })
        .onConflictDoNothing();
      await audit(tx, invite.merchantId, { kind: 'user', id: userId }, 'team.joined', userId, { role: invite.role });
    });
    return { merchantId: invite.merchantId, role: invite.role };
  }

  async decline(userId: string, inviteId: string) {
    const invite = await this.ownInvite(userId, inviteId);
    await this.respond(invite, 'declined', userId);
    return { declined: inviteId };
  }

  /** Marks lapsed invitations. Called before every read of them and by the job. */
  async expireInvites(): Promise<number> {
    const rows = await this.db
      .update(merchantInvites)
      .set({ status: 'expired' })
      .where(and(eq(merchantInvites.status, 'pending'), lt(merchantInvites.expiresAt, new Date())))
      .returning({ id: merchantInvites.id });
    return rows.length;
  }

  // --- Notification preferences ---------------------------------------------------

  async prefs(merchantId: string, userId: string) {
    const { role } = await this.access.require(merchantId, userId, 'merchant:read');
    return prefsFor(role, await this.overrides(merchantId, userId));
  }

  async setPrefs(merchantId: string, userId: string, changes: Array<{ key: string; enabled: boolean }>) {
    const { role } = await this.access.require(merchantId, userId, 'merchant:read');
    const allowed = new Set(prefsFor(role, new Map()).map((p) => p.key));
    for (const c of changes) {
      if (!MERCHANT_ALERTS.some((a) => a.key === c.key)) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown alert "${c.key}"`);
      }
      if (!allowed.has(c.key)) {
        throw new DomainError(ErrorCode.FORBIDDEN, `Your role (${role}) cannot receive "${c.key}" alerts.`);
      }
    }
    await this.db.transaction(async (tx) => {
      for (const c of changes) {
        await tx
          .insert(notificationPrefs)
          .values({ merchantId, userId, eventKey: c.key, enabled: c.enabled })
          .onConflictDoUpdate({
            target: [notificationPrefs.merchantId, notificationPrefs.userId, notificationPrefs.eventKey],
            set: { enabled: c.enabled, updatedAt: new Date() },
          });
      }
    });
    return this.prefs(merchantId, userId);
  }

  private async overrides(merchantId: string, userId: string): Promise<Map<string, boolean>> {
    const rows = await this.db
      .select({ key: notificationPrefs.eventKey, enabled: notificationPrefs.enabled })
      .from(notificationPrefs)
      .where(and(eq(notificationPrefs.merchantId, merchantId), eq(notificationPrefs.userId, userId)));
    return new Map(rows.map((r) => [r.key, r.enabled]));
  }

  // --- Audit log ------------------------------------------------------------------

  async auditTrail(merchantId: string, userId: string, cursor?: string, limitRaw?: string) {
    await this.access.require(merchantId, userId, 'audit:read');
    const limit = parseLimit(limitRaw);
    const after = decodeCursor(cursor);
    const [afterAt, afterId] = after ? after.split('|') : [];
    if (after && (!afterAt || !afterId || Number.isNaN(Date.parse(afterAt)))) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor');
    }
    /*
     * Ordered and compared on the timestamp **truncated to milliseconds**, the
     * precision a JavaScript Date — and so the cursor — can carry. Postgres
     * keeps microseconds; comparing the raw column against a millisecond cursor
     * silently skips every row written in the same millisecond as the last one
     * on the page but a few microseconds earlier. Ordering on the same
     * expression keeps the two consistent, with the id breaking ties.
     */
    const at = sql`date_trunc('milliseconds', ${auditLog.createdAt})`;
    const rows = await this.db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.merchantId, merchantId),
          // The ISO string, cast in SQL: a `Date` in a raw fragment reaches
          // postgres.js untyped and is refused rather than serialised.
          afterAt && afterId ? sql`(${at}, ${auditLog.id}) < (${afterAt}::timestamptz, ${afterId}::uuid)` : undefined,
        ),
      )
      .orderBy(desc(at), desc(auditLog.id))
      .limit(limit + 1);
    const names = await this.profiles.displayNames(
      rows.filter((r) => r.actorKind === 'user' && r.actorId).map((r) => r.actorId!),
    );
    const shaped = rows.map((r) => ({
      id: r.id,
      action: r.action,
      target: r.target,
      detail: r.detail,
      actor: {
        kind: r.actorKind,
        id: r.actorId,
        name: r.actorKind === 'user' && r.actorId ? (names[r.actorId] ?? 'Team member') : r.actorKind === 'api_key' ? 'API key' : 'FinFusion',
      },
      at: r.createdAt,
    }));
    // `toPage` encodes; handing it an encoded value would encode twice.
    return toPage(shaped, limit, (r) => `${new Date(r.at).toISOString()}|${r.id}`);
  }

  // --- Helpers ----------------------------------------------------------------------

  private async member(merchantId: string, userId: string) {
    const [row] = await this.db
      .select()
      .from(merchantMembers)
      .where(and(eq(merchantMembers.merchantId, merchantId), eq(merchantMembers.userId, userId)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'That person is not on this team');
    return row;
  }

  private async inviteRow(inviteId: string): Promise<InviteRow | undefined> {
    const [row] = await this.db.select().from(merchantInvites).where(eq(merchantInvites.id, inviteId)).limit(1);
    return row;
  }

  /** An invitation addressed to the caller and still open — otherwise a 404, never a hint. */
  private async ownInvite(userId: string, inviteId: string): Promise<InviteRow> {
    await this.expireInvites();
    const invite = await this.inviteRow(inviteId);
    if (!invite || invite.inviteeUserId !== userId) throw new DomainError(ErrorCode.NOT_FOUND, 'Invitation not found');
    if (invite.status !== 'pending') {
      throw new DomainError(ErrorCode.CONFLICT, `This invitation was ${invite.status}.`);
    }
    return invite;
  }

  private async respond(invite: InviteRow, status: 'declined' | 'revoked', actorId: string) {
    await this.db.transaction(async (tx) => {
      const [done] = await tx
        .update(merchantInvites)
        .set({ status, respondedAt: new Date() })
        .where(and(eq(merchantInvites.id, invite.id), eq(merchantInvites.status, 'pending')))
        .returning({ id: merchantInvites.id });
      if (!done) throw new DomainError(ErrorCode.CONFLICT, 'This invitation is no longer open.');
      await audit(tx, invite.merchantId, { kind: 'user', id: actorId }, `team.invite_${status}`, invite.id);
    });
  }

  private shapeInvite(r: InviteRow, name: string) {
    return {
      id: r.id,
      invitee: { userId: r.inviteeUserId, label: r.inviteeLabel, displayName: name },
      role: r.role,
      status: r.status,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    };
  }

  private whyNot(actor: MemberRole, target: MemberRole, current?: MemberRole): string {
    if (target === 'owner' || current === 'owner') return 'Ownership cannot be granted or taken away here.';
    if (target === 'admin' || current === 'admin') return 'Only the owner can appoint or remove an admin.';
    return `Your role (${actor}) cannot manage the team.`;
  }
}

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
}
