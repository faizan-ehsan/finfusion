import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { loadMerchantEnv } from '../config/env.js';

export type KycCaseStatus = 'draft' | 'pending' | 'in_review' | 'approved' | 'rejected' | 'more_info';

export interface KybCase {
  id: string;
  status: KycCaseStatus;
  reason: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  documents: Array<{ docType: string; qualityOk: boolean; uploadedAt: string }>;
  requirements: { documents: string[]; requiresLiveness: boolean } | null;
}

const API = '/api/v1';

/**
 * identity-kyc's `/internal/kyb/*` routes — business verification is decided
 * there, beside personal KYC and the admin review queue, and the merchant
 * service only asks. See `kyb-internal.controller.ts` for why the routes are
 * internal and why the case belongs to the owner.
 *
 * A 400 from identity-kyc is the owner's problem to fix (a missing document, a
 * case already submitted) and is passed through with its message; anything
 * else is identity-kyc being unavailable.
 */
@Injectable()
export class KycClient {
  private readonly env = loadMerchantEnv();

  openCase(ownerUserId: string, merchantId: string, businessName: string): Promise<KybCase> {
    return this.call('POST', '/internal/kyb/cases', { ownerUserId, merchantId, businessName });
  }

  getCase(caseId: string): Promise<KybCase> {
    return this.call('GET', `/internal/kyb/cases/${caseId}`);
  }

  addDocument(caseId: string, ownerUserId: string, docType: string, storageKey: string): Promise<KybCase> {
    return this.call('POST', `/internal/kyb/cases/${caseId}/documents`, { ownerUserId, docType, storageKey });
  }

  submit(caseId: string, ownerUserId: string): Promise<KybCase> {
    return this.call('POST', `/internal/kyb/cases/${caseId}/submit`, { ownerUserId });
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.env.KYC_SERVICE_URL}${API}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-internal-key': this.env.INTERNAL_API_KEY },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new ServiceUnavailableException(`Verification service unreachable: ${(e as Error).message}`);
    }
    if (res.ok) return (await res.json()) as T;
    const message = await readMessage(res);
    if (res.status === 400) throw new DomainError(ErrorCode.VALIDATION_ERROR, message);
    if (res.status === 403) throw new DomainError(ErrorCode.FORBIDDEN, message);
    if (res.status === 404) throw new DomainError(ErrorCode.NOT_FOUND, message);
    throw new ServiceUnavailableException(`Verification service answered ${res.status}: ${message}`);
  }
}

async function readMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string }; message?: string };
    return body.error?.message ?? body.message ?? res.statusText;
  } catch {
    return res.statusText;
  }
}
