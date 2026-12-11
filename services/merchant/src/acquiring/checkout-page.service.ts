import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { checkoutSessions, merchants } from '../db/schema.js';
import { MoneyClient } from '../clients/money.client.js';
import { CheckoutSessionsService } from './sessions.service.js';
import { CheckoutSettingsService } from './settings.service.js';
import { brand } from './links.service.js';
import { isUuid, lineItemsView, major } from './common.js';
import { attemptView } from './views.js';
import { TEST_THREE_DS_CODE, type TestOutcome } from './acquiring.service.js';

/**
 * What the hosted checkout page (`/checkout/[id]`, ADR-016) renders.
 *
 * Public — whoever holds the link can see what they are being asked to pay and
 * to whom, which is the point of a link. It shows nothing a customer should
 * not see: no customer email, no metadata (a merchant's own bookkeeping), no
 * fee or reserve, no ids beyond the session's own.
 */
@Injectable()
export class CheckoutPageService {
  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly money: MoneyClient,
    private readonly sessions: CheckoutSessionsService,
    private readonly settings: CheckoutSettingsService,
  ) {}

  async view(sessionId: string) {
    if (!isUuid(sessionId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Checkout not found');
    const [found] = await this.handle.db.select().from(checkoutSessions).where(eq(checkoutSessions.id, sessionId)).limit(1);
    if (!found) throw new DomainError(ErrorCode.NOT_FOUND, 'Checkout not found');
    const s = await this.sessions.expireIfDue(found);
    const [[merchant], settings, scale, attempts] = await Promise.all([
      this.handle.db.select().from(merchants).where(eq(merchants.id, s.merchantId)).limit(1),
      this.settings.get(s.merchantId),
      this.money.assetScale(s.asset),
      this.sessions.attempts(s.id),
    ]);
    const latest = attempts[0] ?? null;
    // The challenge the attempt is waiting on — named, so the type knows it is a string when there is one.
    const challengeId = latest?.status === 'requires_action' ? latest.challengeId : null;
    const nextAction =
      latest && challengeId
        ? {
            type: 'three_ds' as const,
            challengeId,
            test: s.mode === 'test',
            authorizationId: s.mode === 'live' ? latest.cardAuthorizationId : null,
            // The fixed test code is printed on the test checkout on purpose —
            // it is a sandbox, and the page says so.
            ...(s.mode === 'test' ? { demoCode: TEST_THREE_DS_CODE } : {}),
          }
        : null;
    return {
      id: s.id,
      mode: s.mode,
      status: s.status,
      source: s.source,
      asset: s.asset,
      amount: major(s.amountMinor, scale)!,
      description: s.description,
      lineItems: lineItemsView(s.lineItems, scale),
      orderReference: s.orderReference,
      allowedMethods: s.allowedMethods,
      savePaymentMethod: s.savePaymentMethod,
      collectEmail: settings.collectEmail,
      /** Where to send the customer when paid — only once it is paid. */
      successUrl: s.status === 'completed' && s.successUrl ? withSessionId(s.successUrl, s.id) : null,
      cancelUrl: s.cancelUrl,
      expiresAt: s.expiresAt.toISOString(),
      completedAt: s.completedAt?.toISOString() ?? null,
      lastError: s.lastErrorCode ? { code: s.lastErrorCode, message: s.lastErrorMessage } : null,
      merchant: brand(merchant, settings),
      attempt: latest ? attemptView(latest) : null,
      nextAction,
      /** Test checkouts list the outcomes a tester may choose. */
      testOutcomes: s.mode === 'test' ? TEST_OUTCOMES : null,
    };
  }
}

const TEST_OUTCOMES: TestOutcome[] = ['succeed', 'decline', 'three_ds'];

function withSessionId(url: string, sessionId: string): string {
  const u = new URL(url);
  u.searchParams.set('session_id', sessionId);
  return u.toString();
}
