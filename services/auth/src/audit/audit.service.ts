import { Inject, Injectable, Logger } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { auditEvents } from '../db/schema.js';

/**
 * Every security-relevant thing that happens to an account (M01 §1 "audit log
 * on all auth + KYC decisions"), written to `identity.audit_events`, which a
 * trigger keeps append-only.
 *
 * The names are a closed list so a dashboard or a reviewer can count them; a
 * free-text action would drift ("login_failed", "failed_login", "loginFail").
 */
export type AuditAction =
  | 'signup'
  | 'login'
  | 'login_locked'
  | 'mfa_challenge'
  | 'mfa_verify'
  | 'passkey_login'
  | 'passkey_registered'
  | 'passkey_removed'
  | 'refresh_reuse_detected'
  | 'logout'
  | 'password_changed'
  | 'password_reset'
  | 'totp_enabled'
  | 'totp_disabled'
  | 'recovery_codes_generated'
  | 'recovery_code_used'
  | 'session_revoked'
  | 'step_up'
  | 'device_trusted'
  | 'device_untrusted'
  | 'device_removed'
  | 'anti_phishing_changed'
  | 'signing_key_rotated';

export interface AuditEntry {
  userId?: string | null;
  action: AuditAction;
  outcome: 'success' | 'failure';
  ip?: string | null;
  userAgent?: string | null;
  detail?: Record<string, unknown>;
}

export interface AuditView {
  id: number;
  action: AuditAction;
  outcome: 'success' | 'failure';
  ip: string | null;
  userAgent: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(@Inject(DB) private readonly handle: AuthDb) {}

  /**
   * Written, never thrown from. A login that worked must not fail because the
   * audit insert did; the failure is logged loudly instead, so it is seen.
   */
  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.handle.db.insert(auditEvents).values({
        userId: entry.userId ?? null,
        action: entry.action,
        outcome: entry.outcome,
        ip: entry.ip ?? null,
        userAgent: entry.userAgent ?? null,
        detail: entry.detail ?? {},
      });
    } catch (e) {
      this.logger.error(`audit write failed for ${entry.action}: ${(e as Error).message}`);
    }
  }

  /**
   * An account's own security activity, newest first — the "recent activity"
   * list on the security screens. Reads one row past `limit` so the caller can
   * say whether there is more (doc 12 §4).
   */
  async forUser(userId: string, limit: number): Promise<AuditView[]> {
    const rows = await this.handle.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.userId, userId))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(limit + 1);
    return rows.map((r) => ({
      id: r.id,
      action: r.action as AuditAction,
      outcome: r.outcome,
      ip: r.ip,
      userAgent: r.userAgent,
      detail: r.detail,
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
