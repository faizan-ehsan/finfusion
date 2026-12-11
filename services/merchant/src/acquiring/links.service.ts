import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DomainError, ErrorCode, parseLimit } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { merchants, paymentButtons, paymentLinks, type KeyMode } from '../db/schema.js';
import type { MerchantRow } from '../access/merchant-access.service.js';
import { MoneyClient } from '../clients/money.client.js';
import { audit } from '../audit/audit.js';
import { randomBase62 } from '../crypto/secrets.js';
import { loadMerchantEnv } from '../config/env.js';
import { assertCanTakePayments, assertChargeable, CheckoutSessionsService } from './sessions.service.js';
import { CheckoutSettingsService, parseMethods } from './settings.service.js';
import { checkUrl, isUniqueViolation, isUuid, keysetOrder, keysetPage, keysetWhere, major, parseAmount, where } from './common.js';

type LinkRow = typeof paymentLinks.$inferSelect;
type ButtonRow = typeof paymentButtons.$inferSelect;

const BUTTON_LABELS = ['pay', 'buy', 'donate', 'checkout', 'book'] as const;

/** A fixed amount, or an open one inside an optional range — shared by links and buttons. */
interface Pricing {
  amountMinor: bigint | null;
  minAmountMinor: bigint | null;
  maxAmountMinor: bigint | null;
}

/**
 * The reusable ways into a checkout (M06): payment links to share, static QR
 * codes for a counter, pay buttons for the JS SDK, and the point of sale's
 * one-off dynamic QR.
 *
 * Each public entry point only *opens* a checkout session; the amount is this
 * row's, or the customer's within this row's range — never the page's. That is
 * what makes a button whose id is in a merchant's page source safe to publish.
 */
@Injectable()
export class LinksService {
  private readonly env = loadMerchantEnv();

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly sessions: CheckoutSessionsService,
    private readonly settings: CheckoutSettingsService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- Payment links and static QR ---------------------------------------------------------

  /**
   * `/checkout/l/<slug>` on the web app — not `/pay/<token>`, which is the
   * person-to-person payment link M03 shipped and a different thing entirely.
   */
  linkUrl(slug: string): string {
    return `${this.env.WEB_URL.replace(/\/$/, '')}/checkout/l/${slug}`;
  }

  async createLink(merchant: MerchantRow, mode: KeyMode, userId: string, input: Record<string, unknown>) {
    const kind = input.kind === 'static_qr' ? 'static_qr' : input.kind === undefined || input.kind === 'link' ? 'link' : null;
    if (!kind) throw new DomainError(ErrorCode.VALIDATION_ERROR, 'kind must be link or static_qr', [{ field: 'kind', issue: 'malformed' }]);
    const title = requiredText(input.title, 'title', 80);
    const { asset, scale } = await this.asset(merchant, input.asset);
    const pricing = this.pricing(input, scale, asset);
    if (kind === 'static_qr' && pricing.amountMinor !== null) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'A static QR code lets the customer enter the amount — leave amount empty', [
        { field: 'amount', issue: 'static_qr_open_amount' },
      ]);
    }
    const settings = await this.settings.get(merchant.id);
    const maxUses = input.maxUses === undefined || input.maxUses === null ? null : positiveInt(input.maxUses, 'maxUses', 1_000_000);
    const expiresAt = input.expiresAt ? futureDate(input.expiresAt, 'expiresAt') : null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          const [row] = await tx
            .insert(paymentLinks)
            .values({
              merchantId: merchant.id,
              mode,
              kind,
              slug: randomBase62(10),
              title,
              description: optionalText(input.description, 'description', 200),
              asset,
              amountMinor: pricing.amountMinor?.toString() ?? null,
              minAmountMinor: pricing.minAmountMinor?.toString() ?? null,
              maxAmountMinor: pricing.maxAmountMinor?.toString() ?? null,
              allowedMethods: input.allowedMethods === undefined ? settings.defaultMethods : parseMethods(input.allowedMethods),
              maxUses,
              expiresAt,
              successUrl: checkUrl(input.successUrl, 'successUrl', mode),
              createdBy: userId,
            })
            .returning();
          await audit(tx, merchant.id, { kind: 'user', id: userId }, 'link.created', row.id, { kind, mode });
          return this.linkView(row, scale);
        });
      } catch (e) {
        // A ten-character base62 slug colliding is a one-in-10^17 event; try again rather than fail.
        if (!isUniqueViolation(e) || attempt === 2) throw e;
      }
    }
    throw new DomainError(ErrorCode.INTERNAL, 'Could not create the link');
  }

  async updateLink(merchantId: string, mode: KeyMode, id: string, userId: string, input: Record<string, unknown>) {
    const row = await this.linkRow(merchantId, mode, id);
    const set: Partial<typeof paymentLinks.$inferInsert> = { updatedAt: new Date() };
    if (input.title !== undefined) set.title = requiredText(input.title, 'title', 80);
    if (input.description !== undefined) set.description = optionalText(input.description, 'description', 200);
    if (input.active !== undefined) set.active = input.active === true;
    if (input.allowedMethods !== undefined) set.allowedMethods = parseMethods(input.allowedMethods);
    if (input.successUrl !== undefined) set.successUrl = checkUrl(input.successUrl, 'successUrl', mode);
    if (input.expiresAt !== undefined) set.expiresAt = input.expiresAt === null ? null : futureDate(input.expiresAt, 'expiresAt');
    const [updated] = await this.db.transaction(async (tx) => {
      const out = await tx.update(paymentLinks).set(set).where(eq(paymentLinks.id, row.id)).returning();
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'link.updated', row.id, { fields: Object.keys(input) });
      return out;
    });
    return this.linkView(updated, await this.money.assetScale(updated.asset));
  }

  async listLinks(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select()
      .from(paymentLinks)
      .where(where(eq(paymentLinks.merchantId, merchantId), eq(paymentLinks.mode, mode), keysetWhere(paymentLinks.createdAt, paymentLinks.id, q.cursor)))
      .orderBy(...keysetOrder(paymentLinks.createdAt, paymentLinks.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const scales = await this.sessions.scales(page.data.map((r) => r.asset));
    return { data: page.data.map((r) => this.linkView(r, scales.get(r.asset)!)), meta: page.meta };
  }

  async getLink(merchantId: string, mode: KeyMode, id: string) {
    const row = await this.linkRow(merchantId, mode, id);
    return this.linkView(row, await this.money.assetScale(row.asset));
  }

  /** What the public `/checkout/l/:slug` page shows before the customer chooses an amount. */
  async publicLink(slug: string) {
    const { link, merchant } = await this.bySlug(slug);
    const scale = await this.money.assetScale(link.asset);
    const settings = await this.settings.get(merchant.id);
    return {
      slug: link.slug,
      kind: link.kind,
      mode: link.mode,
      title: link.title,
      description: link.description,
      asset: link.asset,
      amount: major(link.amountMinor, scale),
      minAmount: major(link.minAmountMinor, scale),
      maxAmount: major(link.maxAmountMinor, scale),
      available: this.unavailableReason(link) === null,
      unavailableReason: this.unavailableReason(link),
      merchant: brand(merchant, settings),
    };
  }

  /** A customer opens a link: a fresh session at the link's price, or the amount they typed inside its range. */
  async openLink(slug: string, input: { amount?: unknown; email?: unknown }) {
    const { link, merchant } = await this.bySlug(slug);
    const reason = this.unavailableReason(link);
    if (reason) throw new DomainError(ErrorCode.CONFLICT, reason, [{ issue: 'link_unavailable' }]);
    const scale = await this.money.assetScale(link.asset);
    const amountMinor = this.chosenAmount(link, input.amount, scale);
    return this.sessions.create(
      merchant,
      link.mode,
      {
        amount: major(amountMinor, scale),
        asset: link.asset,
        description: link.title,
        allowedMethods: link.allowedMethods,
        successUrl: link.successUrl ?? undefined,
        customerEmail: typeof input.email === 'string' && input.email ? input.email : undefined,
      },
      { source: link.kind === 'static_qr' ? 'pos' : 'link', sourceRef: link.id, createdBy: { kind: 'public', id: null } },
    );
  }

  // --- Pay buttons --------------------------------------------------------------------------------

  async createButton(merchant: MerchantRow, mode: KeyMode, userId: string, input: Record<string, unknown>) {
    const name = requiredText(input.name, 'name', 60);
    const label = input.label === undefined ? 'pay' : input.label;
    if (typeof label !== 'string' || !(BUTTON_LABELS as readonly string[]).includes(label)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `label must be one of: ${BUTTON_LABELS.join(', ')}`, [{ field: 'label', issue: 'malformed' }]);
    }
    const { asset, scale } = await this.asset(merchant, input.asset);
    const pricing = this.pricing(input, scale, asset);
    const settings = await this.settings.get(merchant.id);
    const [row] = await this.db.transaction(async (tx) => {
      const out = await tx
        .insert(paymentButtons)
        .values({
          merchantId: merchant.id,
          mode,
          name,
          label: label as ButtonRow['label'],
          description: optionalText(input.description, 'description', 200),
          asset,
          amountMinor: pricing.amountMinor?.toString() ?? null,
          minAmountMinor: pricing.minAmountMinor?.toString() ?? null,
          maxAmountMinor: pricing.maxAmountMinor?.toString() ?? null,
          allowedMethods: input.allowedMethods === undefined ? settings.defaultMethods : parseMethods(input.allowedMethods),
          allowedOrigins: origins(input.allowedOrigins, mode),
          style: buttonStyle(input.style),
          successUrl: checkUrl(input.successUrl, 'successUrl', mode),
          createdBy: userId,
        })
        .returning();
      await audit(tx, merchant.id, { kind: 'user', id: userId }, 'button.created', out[0].id, { mode });
      return out;
    });
    return this.buttonView(row, scale);
  }

  async updateButton(merchantId: string, mode: KeyMode, id: string, userId: string, input: Record<string, unknown>) {
    const row = await this.buttonRow(merchantId, mode, id);
    const set: Partial<typeof paymentButtons.$inferInsert> = { updatedAt: new Date() };
    if (input.name !== undefined) set.name = requiredText(input.name, 'name', 60);
    if (input.description !== undefined) set.description = optionalText(input.description, 'description', 200);
    if (input.active !== undefined) set.active = input.active === true;
    if (input.allowedMethods !== undefined) set.allowedMethods = parseMethods(input.allowedMethods);
    if (input.allowedOrigins !== undefined) set.allowedOrigins = origins(input.allowedOrigins, mode);
    if (input.style !== undefined) set.style = buttonStyle(input.style);
    if (input.successUrl !== undefined) set.successUrl = checkUrl(input.successUrl, 'successUrl', mode);
    const [updated] = await this.db.transaction(async (tx) => {
      const out = await tx.update(paymentButtons).set(set).where(eq(paymentButtons.id, row.id)).returning();
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'button.updated', row.id, { fields: Object.keys(input) });
      return out;
    });
    return this.buttonView(updated, await this.money.assetScale(updated.asset));
  }

  async listButtons(merchantId: string, mode: KeyMode, q: { limit?: string; cursor?: string }) {
    const limit = parseLimit(q.limit);
    const rows = await this.db
      .select()
      .from(paymentButtons)
      .where(where(eq(paymentButtons.merchantId, merchantId), eq(paymentButtons.mode, mode), keysetWhere(paymentButtons.createdAt, paymentButtons.id, q.cursor)))
      .orderBy(...keysetOrder(paymentButtons.createdAt, paymentButtons.id))
      .limit(limit + 1);
    const page = keysetPage(rows, limit);
    const scales = await this.sessions.scales(page.data.map((r) => r.asset));
    return { data: page.data.map((r) => this.buttonView(r, scales.get(r.asset)!)), meta: page.meta };
  }

  /** What the JS SDK renders: public, so nothing here is secret or merchant-internal. */
  async publicButton(id: string, origin: string | undefined) {
    const { button, merchant } = await this.buttonById(id);
    this.assertOrigin(button, origin);
    const scale = await this.money.assetScale(button.asset);
    const settings = await this.settings.get(merchant.id);
    return {
      id: button.id,
      mode: button.mode,
      label: button.label,
      name: button.name,
      description: button.description,
      asset: button.asset,
      amount: major(button.amountMinor, scale),
      minAmount: major(button.minAmountMinor, scale),
      maxAmount: major(button.maxAmountMinor, scale),
      style: button.style,
      active: button.active,
      merchant: brand(merchant, settings),
    };
  }

  /** A click on a button: a new session at the button's price, from an allowed origin only. */
  async buttonSession(id: string, origin: string | undefined, input: { amount?: unknown }) {
    const { button, merchant } = await this.buttonById(id);
    this.assertOrigin(button, origin);
    if (!button.active) throw new DomainError(ErrorCode.CONFLICT, 'This button is switched off', [{ issue: 'button_inactive' }]);
    const scale = await this.money.assetScale(button.asset);
    const amountMinor = this.chosenAmount(button, input.amount, scale);
    return this.sessions.create(
      merchant,
      button.mode,
      {
        amount: major(amountMinor, scale),
        asset: button.asset,
        description: button.description ?? button.name,
        allowedMethods: button.allowedMethods,
        successUrl: button.successUrl ?? undefined,
      },
      { source: 'button', sourceRef: button.id, createdBy: { kind: 'public', id: null } },
    );
  }

  // --- Point of sale (dynamic QR) --------------------------------------------------------------------

  /**
   * The cashier types an amount; the till shows a QR code for a session that
   * lives fifteen minutes; the customer scans and pays on their phone — or taps
   * their card, for which the session accepts `presentment: tap`.
   */
  async posSession(merchant: MerchantRow, mode: KeyMode, userId: string, input: Record<string, unknown>) {
    assertCanTakePayments(merchant, mode);
    return this.sessions.create(
      merchant,
      mode,
      {
        amount: input.amount,
        asset: input.asset,
        description: input.description ?? 'In-store purchase',
        orderReference: input.reference,
        allowedMethods: input.allowedMethods,
      },
      { source: 'pos', createdBy: { kind: 'user', id: userId }, defaultTtlMinutes: 15 },
    );
  }

  /**
   * The cashier calls a sale off: the till's QR code closes, so a customer who
   * scanned it a moment ago is told it lapsed rather than paying for a sale the
   * shop has already rung up again. A cashier holds `pos:operate`, not
   * `checkout:manage`, so this is the one session a cashier may close — and only
   * an in-store one: any other checkout is not found from here.
   */
  async posCancel(merchantId: string, mode: KeyMode, sessionId: string) {
    const session = await this.sessions.get(merchantId, mode, sessionId);
    if (session.source !== 'pos') throw new DomainError(ErrorCode.NOT_FOUND, 'No in-store payment with this id');
    return this.sessions.expire(merchantId, mode, sessionId);
  }

  // --- Helpers ------------------------------------------------------------------------------------------

  private unavailableReason(link: LinkRow): string | null {
    if (!link.active) return 'This payment link has been switched off.';
    if (link.expiresAt && link.expiresAt < new Date()) return 'This payment link has expired.';
    if (link.maxUses !== null && link.uses >= link.maxUses) return 'This payment link has been used as many times as it allows.';
    return null;
  }

  private chosenAmount(row: { amountMinor: string | null; minAmountMinor: string | null; maxAmountMinor: string | null; asset: string }, raw: unknown, scale: number): bigint {
    if (row.amountMinor !== null) return BigInt(row.amountMinor);
    const amount = parseAmount(raw, scale);
    assertChargeable(amount, scale, row.asset);
    if (row.minAmountMinor !== null && amount < BigInt(row.minAmountMinor)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `The smallest amount here is ${major(row.minAmountMinor, scale)} ${row.asset}`, [
        { field: 'amount', issue: 'below_minimum' },
      ]);
    }
    if (row.maxAmountMinor !== null && amount > BigInt(row.maxAmountMinor)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `The largest amount here is ${major(row.maxAmountMinor, scale)} ${row.asset}`, [
        { field: 'amount', issue: 'above_maximum' },
      ]);
    }
    return amount;
  }

  private pricing(input: Record<string, unknown>, scale: number, asset: string): Pricing {
    const has = (k: string) => input[k] !== undefined && input[k] !== null && input[k] !== '';
    if (has('amount')) {
      if (has('minAmount') || has('maxAmount')) {
        throw new DomainError(ErrorCode.VALIDATION_ERROR, 'Give a fixed amount, or a range for the customer to choose in — not both', [
          { field: 'amount', issue: 'fixed_and_range' },
        ]);
      }
      const amountMinor = parseAmount(input.amount, scale);
      assertChargeable(amountMinor, scale, asset);
      return { amountMinor, minAmountMinor: null, maxAmountMinor: null };
    }
    const minAmountMinor = has('minAmount') ? parseAmount(input.minAmount, scale, 'minAmount') : null;
    const maxAmountMinor = has('maxAmount') ? parseAmount(input.maxAmount, scale, 'maxAmount') : null;
    if (minAmountMinor !== null) assertChargeable(minAmountMinor, scale, asset, 'minAmount');
    if (maxAmountMinor !== null) assertChargeable(maxAmountMinor, scale, asset, 'maxAmount');
    if (minAmountMinor !== null && maxAmountMinor !== null && maxAmountMinor < minAmountMinor) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'maxAmount must be at least minAmount', [{ field: 'maxAmount', issue: 'below_min' }]);
    }
    return { amountMinor: null, minAmountMinor, maxAmountMinor };
  }

  private async asset(merchant: MerchantRow, raw: unknown) {
    const asset = typeof raw === 'string' && raw ? raw.toUpperCase() : merchant.defaultAsset;
    if (!(await this.money.fiatAssets()).includes(asset)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `${asset} is not a currency this merchant can take`, [{ field: 'asset', issue: 'unsupported' }]);
    }
    return { asset, scale: await this.money.assetScale(asset) };
  }

  private assertOrigin(button: ButtonRow, origin: string | undefined): void {
    if (button.allowedOrigins.length === 0) return;
    if (!origin || !button.allowedOrigins.includes(origin.replace(/\/$/, ''))) {
      // Not found rather than forbidden: a button copied onto a site it was
      // not made for should look like it does not exist there.
      throw new DomainError(ErrorCode.NOT_FOUND, 'Payment button not found');
    }
  }

  private async bySlug(slug: string): Promise<{ link: LinkRow; merchant: MerchantRow }> {
    if (typeof slug !== 'string' || !/^[A-Za-z0-9]{10}$/.test(slug)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment link not found');
    const [row] = await this.db
      .select({ link: paymentLinks, merchant: merchants })
      .from(paymentLinks)
      .innerJoin(merchants, eq(merchants.id, paymentLinks.merchantId))
      .where(eq(paymentLinks.slug, slug))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment link not found');
    return row;
  }

  private async buttonById(id: string): Promise<{ button: ButtonRow; merchant: MerchantRow }> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment button not found');
    const [row] = await this.db
      .select({ button: paymentButtons, merchant: merchants })
      .from(paymentButtons)
      .innerJoin(merchants, eq(merchants.id, paymentButtons.merchantId))
      .where(eq(paymentButtons.id, id))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment button not found');
    return row;
  }

  private async linkRow(merchantId: string, mode: KeyMode, id: string): Promise<LinkRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment link not found');
    const [row] = await this.db
      .select()
      .from(paymentLinks)
      .where(and(eq(paymentLinks.id, id), eq(paymentLinks.merchantId, merchantId), eq(paymentLinks.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment link not found');
    return row;
  }

  private async buttonRow(merchantId: string, mode: KeyMode, id: string): Promise<ButtonRow> {
    if (!isUuid(id)) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment button not found');
    const [row] = await this.db
      .select()
      .from(paymentButtons)
      .where(and(eq(paymentButtons.id, id), eq(paymentButtons.merchantId, merchantId), eq(paymentButtons.mode, mode)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'Payment button not found');
    return row;
  }

  linkView(l: LinkRow, scale: number) {
    return {
      id: l.id,
      object: 'payment_link' as const,
      mode: l.mode,
      kind: l.kind,
      slug: l.slug,
      url: this.linkUrl(l.slug),
      title: l.title,
      description: l.description,
      asset: l.asset,
      amount: major(l.amountMinor, scale),
      minAmount: major(l.minAmountMinor, scale),
      maxAmount: major(l.maxAmountMinor, scale),
      allowedMethods: l.allowedMethods,
      active: l.active,
      maxUses: l.maxUses,
      uses: l.uses,
      expiresAt: l.expiresAt?.toISOString() ?? null,
      successUrl: l.successUrl,
      createdAt: l.createdAt.toISOString(),
    };
  }

  buttonView(b: ButtonRow, scale: number) {
    return {
      id: b.id,
      object: 'payment_button' as const,
      mode: b.mode,
      name: b.name,
      label: b.label,
      description: b.description,
      asset: b.asset,
      amount: major(b.amountMinor, scale),
      minAmount: major(b.minAmountMinor, scale),
      maxAmount: major(b.maxAmountMinor, scale),
      allowedMethods: b.allowedMethods,
      allowedOrigins: b.allowedOrigins,
      style: b.style,
      successUrl: b.successUrl,
      active: b.active,
      /** The snippet a merchant pastes into their page (P6.9's SDK reads `data-button`). */
      embed: `<script src="${this.env.WEB_URL.replace(/\/$/, '')}/sdk/finfusion.js" data-button="${b.id}" async></script>`,
      createdAt: b.createdAt.toISOString(),
    };
  }
}

/** The branding a public page may show — never an owner, a user id or anything internal. */
export function brand(m: MerchantRow, s: { logoUrl: string | null; accentColor: string | null; customMessage: string | null; termsUrl: string | null }) {
  return {
    name: m.displayName,
    logoUrl: s.logoUrl,
    accentColor: s.accentColor ?? m.brandColor,
    supportEmail: m.supportEmail,
    website: m.website,
    customMessage: s.customMessage,
    termsUrl: s.termsUrl,
    verified: m.liveEnabledAt !== null,
  };
}

function requiredText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== 'string' || raw.trim().length < 1 || raw.trim().length > max) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be 1–${max} characters`, [{ field, issue: 'malformed' }]);
  }
  return raw.trim();
}

function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  return requiredText(raw, field, max);
}

function positiveInt(raw: unknown, field: string, max: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a whole number from 1 to ${max}`, [{ field, issue: 'malformed' }]);
  }
  return raw;
}

function futureDate(raw: unknown, field: string): Date {
  const d = typeof raw === 'string' ? new Date(raw) : null;
  if (!d || Number.isNaN(d.getTime()) || d <= new Date()) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, `${field} must be a date in the future`, [{ field, issue: 'malformed' }]);
  }
  return d;
}

/**
 * Where a button may be used. Exact origins only — scheme, host and port, no
 * paths and no wildcards — so "my shop" cannot be read as "any subdomain of
 * anything". http only for this machine, and only in test mode.
 */
function origins(raw: unknown, mode: KeyMode): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 20) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'allowedOrigins must be a list of at most 20 origins', [
      { field: 'allowedOrigins', issue: 'malformed' },
    ]);
  }
  return [
    ...new Set(
      raw.map((o, i) => {
        let url: URL;
        try {
          url = new URL(String(o));
        } catch {
          throw new DomainError(ErrorCode.VALIDATION_ERROR, `allowedOrigins[${i}] is not an origin`, [{ field: `allowedOrigins[${i}]`, issue: 'malformed' }]);
        }
        const local = ['localhost', '127.0.0.1'].includes(url.hostname);
        const ok = (url.protocol === 'https:' || (url.protocol === 'http:' && local && mode === 'test')) && (url.pathname === '/' || url.pathname === '');
        if (!ok) {
          throw new DomainError(ErrorCode.VALIDATION_ERROR, `allowedOrigins[${i}] must be an https origin like https://shop.example`, [
            { field: `allowedOrigins[${i}]`, issue: 'malformed' },
          ]);
        }
        return url.origin;
      }),
    ),
  ];
}

const STYLE_KEYS: Record<string, RegExp> = {
  color: /^(brand|black|white|blue)$/,
  shape: /^(rect|pill)$/,
  size: /^(small|medium|large)$/,
};

function buttonStyle(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError(ErrorCode.VALIDATION_ERROR, 'style must be an object', [{ field: 'style', issue: 'malformed' }]);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const pattern = STYLE_KEYS[k];
    if (!pattern || typeof v !== 'string' || !pattern.test(v)) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `style.${k} is not a supported value`, [{ field: `style.${k}`, issue: 'malformed' }]);
    }
    out[k] = v;
  }
  return out;
}
