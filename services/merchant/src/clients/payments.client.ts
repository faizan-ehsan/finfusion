import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode, type ErrorCodeValue } from '@finfusion/dto';
import { TraceContext } from '@finfusion/platform';
import { loadMerchantEnv } from '../config/env.js';

export interface CustomerLimitsRequest {
  paymentId: string;
  userId: string;
  /** From the customer's token; omitted for a mandate charge, and payments looks it up. */
  tier?: string;
  hasStepUp: boolean;
  merchantId: string;
  merchantName: string;
  source: string;
  description: string | null;
  asset: string;
  amountMinor: bigint;
}

const API = '/api/v1/internal';

/**
 * The customer's side of a wallet payment to a merchant (ADR-015): payments owns
 * a customer's limits and feed, so a wallet payment asks it first — *may this
 * customer send this much now?* — and tells it the outcome.
 *
 * A refusal from payments (limits, step-up, risk) comes back as the same
 * `DomainError` payments raised, code and details intact, so the checkout can
 * show "confirm it is you" or "over your daily limit" exactly as the wallet's
 * own send screen would. Anything else is an outage and is thrown as one: the
 * caller must not read "payments did not answer" as "payments said no".
 */
@Injectable()
export class PaymentsClient {
  private readonly env = loadMerchantEnv();

  async authorize(input: CustomerLimitsRequest): Promise<{ usdMinor: string; replayed: boolean }> {
    const body = { ...input, amountMinor: input.amountMinor.toString() };
    return this.post(`${API}/merchant-payments/authorize`, body);
  }

  async complete(paymentId: string, entryId: string): Promise<void> {
    await this.post(`${API}/merchant-payments/${paymentId}/complete`, { entryId });
  }

  async fail(paymentId: string, reason: string): Promise<void> {
    await this.post(`${API}/merchant-payments/${paymentId}/fail`, { reason });
  }

  async refund(paymentId: string, input: { refundId: string; amountMinor: bigint; entryId: string }): Promise<void> {
    await this.post(`${API}/merchant-payments/${paymentId}/refunds`, {
      refundId: input.refundId,
      amountMinor: input.amountMinor.toString(),
      entryId: input.entryId,
    });
  }

  /**
   * A withdrawal reached the owner's wallet (S29): payments records it for the
   * owner's activity feed — "Chai & Co → your wallet +500.00". Keyed by the
   * withdrawal id, so telling it twice lists it once.
   */
  async withdrawal(input: {
    withdrawalId: string;
    userId: string;
    merchantId: string;
    merchantName: string;
    asset: string;
    amountMinor: bigint;
    entryId: string;
  }): Promise<void> {
    await this.post(`${API}/merchant-withdrawals`, { ...input, amountMinor: input.amountMinor.toString() });
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.env.PAYMENTS_SERVICE_URL}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-key': this.env.INTERNAL_API_KEY,
          ...(TraceContext.get()?.traceId ? { 'x-trace-id': TraceContext.get()!.traceId } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new ServiceUnavailableException(`Payments unreachable: ${(e as Error).message}`);
    }
    if (res.ok) return (await res.json()) as T;
    if (res.status >= 500) throw new ServiceUnavailableException(`Payments unavailable (${res.status})`);
    throw await domainErrorFrom(res);
  }
}

/** A 4xx from a sibling service, rebuilt as the `DomainError` it was. */
export async function domainErrorFrom(res: Response): Promise<DomainError> {
  let code: string = ErrorCode.VALIDATION_ERROR;
  let message = res.statusText;
  let details: Array<{ field?: string; issue: string }> | undefined;
  try {
    const body = (await res.json()) as {
      error?: { code?: string; message?: string; details?: Array<{ field?: string; issue: string }> };
      message?: string | string[];
    };
    if (body.error?.code) code = body.error.code;
    else if (res.status === 404) code = ErrorCode.NOT_FOUND;
    else if (res.status === 409) code = ErrorCode.CONFLICT;
    else if (res.status === 403) code = ErrorCode.FORBIDDEN;
    message = body.error?.message ?? (Array.isArray(body.message) ? body.message.join('; ') : body.message) ?? message;
    details = body.error?.details;
  } catch {
    // Not JSON — keep the status text.
  }
  return new DomainError(code as ErrorCodeValue, message, details);
}
