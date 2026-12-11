import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { TraceContext } from '@finfusion/platform';
import { loadMerchantEnv } from '../config/env.js';
import { domainErrorFrom } from './payments.client.js';

export interface CardAuthorization {
  authorizationId: string;
  status: 'approved' | 'pending_3ds';
  amount: string;
  asset: string;
  challengeId?: string;
  expiresAt?: string;
  /** Sandbox only: the 3-D Secure code, shown to the cardholder on the checkout page. */
  demoCode?: string;
  card?: { last4: string; scheme: string };
  credential?: { token: string; last4: string; scheme: string; expMonth: number; expYear: number } | null;
}

export interface AcquirerAuthorizationView {
  authorizationId: string;
  status: string;
  initiatedBy: string;
  asset: string;
  amount: string;
  captured: string;
  declineCode: string | null;
  declineReason: string | null;
  card: { last4: string; scheme: string };
  challenge: { challengeId: string; expiresAt: string } | null;
  captures: Array<{ captureId: string; amount: string }>;
}

/**
 * FinFusion as its own acquirer: the merchant service's route to the card
 * network (card-issuing's `/internal/acquirer/merchants/:id/*`, P6.3a).
 *
 * Every money call carries an Idempotency-Key derived from the payment or
 * refund row, so a retry after a timeout — the reconciliation job's whole
 * purpose — returns the first answer instead of capturing twice.
 *
 * A decline is a `DomainError` (402 `declined`, 403 `forbidden` for a card
 * control), rebuilt from the network's answer with its issue code intact, so
 * the checkout can say "your card is frozen" rather than "something went
 * wrong". Anything 5xx or unreachable is an outage and thrown as one.
 */
@Injectable()
export class CardClient {
  private readonly env = loadMerchantEnv();

  async register(merchantId: string, input: { name: string; mcc: string; country: string }): Promise<void> {
    await this.call('PUT', merchantId, '', input);
  }

  async cardholderAuthorize(
    merchantId: string,
    idempotencyKey: string,
    input: {
      userId: string;
      cardId: string;
      amount: string;
      asset: string;
      storeCredential: boolean;
      /** `contactless` for a tap at a FinFusion point of sale. */
      channel: 'online' | 'contactless';
    },
  ): Promise<CardAuthorization> {
    return this.call('POST', merchantId, '/cardholder-authorize', input, idempotencyKey);
  }

  async merchantAuthorize(
    merchantId: string,
    idempotencyKey: string,
    input: { token: string; amount: string; asset: string },
  ): Promise<CardAuthorization> {
    return this.call('POST', merchantId, '/authorize', input, idempotencyKey);
  }

  /**
   * A zero-amount account check that keeps a card on file without charging it
   * (a free trial, P6.6). Refused with the card's own reason — frozen, expired,
   * online payments off — like an authorization would be.
   */
  async cardholderVerify(
    merchantId: string,
    input: { userId: string; cardId: string; asset: string },
  ): Promise<{ verified: true; card: { last4: string; scheme: string }; credential: { token: string; last4: string; scheme: string; expMonth: number; expYear: number } }> {
    return this.call('POST', merchantId, '/cardholder-verify', input);
  }

  async read(merchantId: string, authorizationId: string): Promise<AcquirerAuthorizationView> {
    return this.call('GET', merchantId, `/authorizations/${authorizationId}`);
  }

  async capture(merchantId: string, idempotencyKey: string, authorizationId: string): Promise<{ captureId: string; amount: string }> {
    return this.call('POST', merchantId, '/capture', { authorizationId }, idempotencyKey);
  }

  async void(merchantId: string, idempotencyKey: string, authorizationId: string): Promise<void> {
    await this.call('POST', merchantId, '/void', { authorizationId }, idempotencyKey);
  }

  async refund(
    merchantId: string,
    idempotencyKey: string,
    input: { captureId: string; amount: string; reason?: string },
  ): Promise<{ refundId: string; amount: string }> {
    return this.call('POST', merchantId, '/refund', input, idempotencyKey);
  }

  /**
   * A card customer's dispute the business lost, returned to the cardholder
   * through the network (S20, the card leg of S28 — P6.8). Keyed by the dispute.
   */
  async chargeback(
    merchantId: string,
    idempotencyKey: string,
    input: { captureId: string; amount: string; reasonCode: string; reason: string },
  ): Promise<{ chargebackId: string; amount: string }> {
    return this.call('POST', merchantId, '/chargeback', input, idempotencyKey);
  }

  /** S30: the business won the dispute behind a cardholder's chargeback. Idempotent on the chargeback. */
  async reverseChargeback(
    merchantId: string,
    chargebackId: string,
  ): Promise<{ chargebackId: string; amount: string; collected: string; uncollected: string; entryId: string | null }> {
    return this.call('POST', merchantId, `/chargebacks/${chargebackId}/reverse`);
  }

  private async call<T>(method: string, merchantId: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.env.CARD_SERVICE_URL}/api/v1/internal/acquirer/merchants/${merchantId}${path}`, {
        method,
        headers: {
          'x-internal-key': this.env.INTERNAL_API_KEY,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
          ...(TraceContext.get()?.traceId ? { 'x-trace-id': TraceContext.get()!.traceId } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new ServiceUnavailableException(`Card network unreachable: ${(e as Error).message}`);
    }
    if (res.ok) return (await res.json()) as T;
    if (res.status >= 500) throw new ServiceUnavailableException(`Card network unavailable (${res.status})`);
    throw await domainErrorFrom(res);
  }
}
