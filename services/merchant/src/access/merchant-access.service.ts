import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { merchantMembers, merchants, type MemberRole } from '../db/schema.js';
import { can, type Permission } from './rbac.js';

export type MerchantRow = typeof merchants.$inferSelect;

export interface Access {
  merchant: MerchantRow;
  role: MemberRole;
}

/** Plain words for the 403, so the portal can say what the role is missing. */
const DOING: Record<Permission, string> = {
  'merchant:read': 'view this business',
  'settings:write': 'change business settings',
  'kyb:manage': 'manage business verification',
  'team:manage': 'manage the team',
  'audit:read': 'view the audit log',
  'payments:read': 'view payments',
  'payments:refund': 'issue refunds',
  'orders:write': 'update orders',
  'customers:read': 'view customers',
  'customers:write': 'edit customers',
  'checkout:manage': 'configure checkout, buttons and links',
  'pos:operate': 'take in-store payments',
  'invoices:read': 'view invoices',
  'invoices:write': 'create and send invoices',
  'subscriptions:read': 'view subscriptions',
  'subscriptions:write': 'manage plans and subscriptions',
  'finance:read': 'view balances, settlements and statements',
  'balance:withdraw': 'withdraw the balance',
  'disputes:read': 'view disputes',
  'disputes:respond': 'respond to disputes',
  'developers:manage': 'manage API keys, webhooks and the sandbox',
};

/**
 * The one gate every portal route passes through: is this person on this
 * merchant's team, and may their role do this?
 *
 * ## Not a member is a 404, not a 403
 *
 * P06 §Security names "IDOR across merchants". A 403 for someone else's
 * merchant id would confirm that the id exists — an enumeration oracle over
 * every business on the platform. So a stranger gets exactly what a
 * non-existent id gets. A 403 is reserved for team members whose *role* falls
 * short, who already know the merchant exists and need to be told why they
 * cannot act.
 */
@Injectable()
export class MerchantAccess {
  constructor(@Inject(DB) private readonly handle: MerchantDb) {}

  async require(merchantId: string, userId: string, permission: Permission): Promise<Access> {
    const [row] = await this.handle.db
      .select({ merchant: merchants, role: merchantMembers.role })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(and(eq(merchantMembers.merchantId, merchantId), eq(merchantMembers.userId, userId)))
      .limit(1);

    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Merchant not found');
    if (!can(row.role, permission)) {
      throw new DomainError(
        ErrorCode.FORBIDDEN,
        `Your role (${row.role}) cannot ${DOING[permission]}. Ask the owner or an admin.`,
      );
    }
    return { merchant: row.merchant, role: row.role };
  }

  /**
   * As `require`, and the merchant must not be suspended. For anything that
   * moves money or takes a new payment; reads and settings stay available to a
   * suspended merchant so they can see why and fix it.
   */
  async requireActive(merchantId: string, userId: string, permission: Permission): Promise<Access> {
    const access = await this.require(merchantId, userId, permission);
    if (access.merchant.status !== 'active') {
      throw new DomainError(ErrorCode.FORBIDDEN, 'This business is suspended. Contact support.');
    }
    return access;
  }
}
