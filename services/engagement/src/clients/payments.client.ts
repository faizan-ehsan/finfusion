import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode, type ErrorCodeValue } from '@finfusion/dto';
import { loadEngagementEnv } from '../config/env.js';

/** One cash operation as payments needs to know it (`services/payments/src/agent-cash`). */
export interface AgentCashRecord {
  id: string;
  userId: string;
  agentId: string;
  agentName: string;
  agentCode: string;
  amountMinor: bigint;
  feeMinor: bigint;
}

const API = '/api/v1/internal/agent-cash';

/**
 * The customer's side of cash at an agent (ADR-019 §3). Payments owns a
 * customer's limits and their feed, so:
 *
 * - a **cash-out** asks it first — *may this customer take this much out now?*
 *   (amount and fee together, against the same tier limits as every other
 *   outgoing movement, ADR-010) — and then tells it the outcome;
 * - a **cash-in** tells it once the ledger has moved, so it is in the feed.
 *
 * A refusal comes back as the `DomainError` payments raised, code and details
 * intact ("over your daily limit"), and anything else is thrown as an outage:
 * "payments did not answer" is never read as "payments said no" — or yes.
 */
@Injectable()
export class PaymentsClient {
  private readonly env = loadEngagementEnv();

  async authorizeCashOut(op: AgentCashRecord): Promise<{ status: string; replayed: boolean }> {
    return this.post(`${API}/cash-out/authorize`, this.body(op));
  }

  async completeCashOut(id: string, entryId: string): Promise<void> {
    await this.post(`${API}/${id}/complete`, { entryId });
  }

  /** It did not happen. A 404 — payments never heard of it — is the same answer. */
  async failCashOut(id: string, reason: string): Promise<void> {
    try {
      await this.post(`${API}/${id}/fail`, { reason });
    } catch (e) {
      if (e instanceof DomainError && (e.code === ErrorCode.NOT_FOUND || e.code === ErrorCode.CONFLICT)) return;
      throw e;
    }
  }

  async recordCashIn(op: AgentCashRecord & { entryId: string }): Promise<void> {
    await this.post(`${API}/cash-in`, { ...this.body(op), entryId: op.entryId });
  }

  private body(op: AgentCashRecord) {
    return {
      id: op.id,
      userId: op.userId,
      agentId: op.agentId,
      agentName: op.agentName,
      agentCode: op.agentCode,
      asset: 'PKR',
      amountMinor: op.amountMinor.toString(),
      feeMinor: op.feeMinor.toString(),
    };
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.env.PAYMENTS_SERVICE_URL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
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
