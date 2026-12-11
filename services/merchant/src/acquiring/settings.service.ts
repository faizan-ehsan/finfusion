import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { checkoutSettings, PAYMENT_METHODS, type PaymentMethod } from '../db/schema.js';
import { audit } from '../audit/audit.js';

export interface CheckoutSettingsView {
  logoUrl: string | null;
  accentColor: string | null;
  defaultMethods: PaymentMethod[];
  sessionTtlMinutes: number;
  collectEmail: boolean;
  customMessage: string | null;
  termsUrl: string | null;
  updatedAt: string | null;
}

export const DEFAULT_SETTINGS: CheckoutSettingsView = {
  logoUrl: null,
  accentColor: null,
  defaultMethods: ['wallet', 'card'],
  sessionTtlMinutes: 60,
  collectEmail: false,
  customMessage: null,
  termsUrl: null,
  updatedAt: null,
};

export function parseMethods(raw: unknown, field = 'allowedMethods'): PaymentMethod[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.some((m) => !(PAYMENT_METHODS as readonly unknown[]).includes(m))) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must list at least one of: ${PAYMENT_METHODS.join(', ')}`, [
      { field, issue: 'malformed' },
    ]);
  }
  return [...new Set(raw as PaymentMethod[])];
}

/**
 * How a merchant's hosted checkout looks and behaves (portal "Checkout config
 * + branding"). Absent a row, the defaults above apply — a new merchant's
 * checkout works before anyone has opened the settings page.
 */
@Injectable()
export class CheckoutSettingsService {
  constructor(@Inject(DB) private readonly handle: MerchantDb) {}

  async get(merchantId: string): Promise<CheckoutSettingsView> {
    const [row] = await this.handle.db.select().from(checkoutSettings).where(eq(checkoutSettings.merchantId, merchantId)).limit(1);
    if (!row) return DEFAULT_SETTINGS;
    return {
      logoUrl: row.logoUrl,
      accentColor: row.accentColor,
      defaultMethods: row.defaultMethods,
      sessionTtlMinutes: row.sessionTtlMinutes,
      collectEmail: row.collectEmail,
      customMessage: row.customMessage,
      termsUrl: row.termsUrl,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async put(merchantId: string, userId: string, input: Record<string, unknown>): Promise<CheckoutSettingsView> {
    const current = await this.get(merchantId);
    const next = {
      logoUrl: pick(input.logoUrl, current.logoUrl, (v) => typeof v === 'string' && /^https:\/\/\S{1,1990}$/.test(v), 'logoUrl', 'an https URL'),
      accentColor: pick(input.accentColor, current.accentColor, (v) => typeof v === 'string' && /^#[0-9A-Fa-f]{6}$/.test(v), 'accentColor', 'a colour like #4F46E5'),
      defaultMethods: input.defaultMethods === undefined ? current.defaultMethods : parseMethods(input.defaultMethods, 'defaultMethods'),
      sessionTtlMinutes: ttl(input.sessionTtlMinutes, current.sessionTtlMinutes),
      collectEmail: input.collectEmail === undefined ? current.collectEmail : input.collectEmail === true,
      customMessage: pick(input.customMessage, current.customMessage, (v) => typeof v === 'string' && v.length <= 280, 'customMessage', 'at most 280 characters'),
      termsUrl: pick(input.termsUrl, current.termsUrl, (v) => typeof v === 'string' && /^https?:\/\/\S{1,1990}$/.test(v), 'termsUrl', 'a URL'),
    };
    await this.handle.db.transaction(async (tx) => {
      await tx
        .insert(checkoutSettings)
        .values({ merchantId, ...next, updatedBy: userId, updatedAt: new Date() })
        .onConflictDoUpdate({ target: checkoutSettings.merchantId, set: { ...next, updatedBy: userId, updatedAt: new Date() } });
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'checkout.settings_updated', null, {
        fields: Object.keys(input).filter((k) => k in next),
      });
    });
    return this.get(merchantId);
  }
}

/** Session lifetime: unchanged when absent, back to the default when cleared, else 5–1440 minutes. */
function ttl(raw: unknown, current: number): number {
  if (raw === undefined) return current;
  if (raw === null || raw === '') return DEFAULT_SETTINGS.sessionTtlMinutes;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 5 || raw > 1440) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'sessionTtlMinutes must be minutes from 5 to 1440', [
      { field: 'sessionTtlMinutes', issue: 'malformed' },
    ]);
  }
  return raw;
}

/** A setting from the request: unchanged when absent, cleared by null or "", else validated. */
function pick<T>(raw: unknown, current: T, ok: (v: unknown) => boolean, field: string, expected: string): T | null {
  if (raw === undefined) return current;
  if (raw === null || raw === '') return null;
  if (!ok(raw)) throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be ${expected}`, [{ field, issue: 'malformed' }]);
  return raw as T;
}
