import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toWireEntry, assertBalanced, type LedgerEntryInput } from '@finfusion/ledger-kit';
import { loadCardEnv } from '../config/env.js';

interface PostEntryResult {
  entryId: string;
  replayed: boolean;
}

const API = '/api/v1';

/**
 * The card service's only route to the ledger, mirroring the payments service's
 * client exactly.
 *
 * It never touches the money schema directly: every movement goes through
 * `POST /internal/ledger/entries`, which re-validates balance, positivity and
 * the overdraft guard. A card authorization is the first movement in this
 * system that a *third party* initiates — a merchant, through the network — so
 * the guard mattering is not theoretical here.
 */
@Injectable()
export class MoneyClient {
  private readonly env = loadCardEnv();
  private assetScales: Map<string, number> | null = null;

  async postEntry(entry: LedgerEntryInput): Promise<PostEntryResult> {
    assertBalanced(entry);

    const res = await this.fetch(`${API}/internal/ledger/entries`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': entry.idempotencyKey,
      },
      body: JSON.stringify(toWireEntry(entry)),
    });

    if (res.ok) {
      const body = (await res.json()) as PostEntryResult;
      return { entryId: body.entryId, replayed: body.replayed };
    }

    const detail = await this.readError(res);

    // 422 is a business outcome — the cardholder does not have the money — and
    // becomes a 402 decline at the network edge, not a 500.
    if (res.status === 422) throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, detail);
    if (res.status === 400) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `ledger rejected the entry: ${detail}`);
    }
    throw new ServiceUnavailableException(`Ledger unavailable (${res.status}): ${detail}`);
  }

  /**
   * Signed, CR-positive balance of one account, in minor units (P6.8): what a
   * chargeback reversal can take back from a cardholder before the rest falls
   * to the issuer's losses.
   */
  async balance(accountCode: string): Promise<bigint> {
    const res = await this.fetch(`${API}/internal/ledger/balance?account=${encodeURIComponent(accountCode)}`);
    if (!res.ok) throw new ServiceUnavailableException(`Ledger balance unavailable (${res.status})`);
    const body = (await res.json()) as { balanceMinor: string };
    return BigInt(body.balanceMinor);
  }

  /** Decimal places for an asset, so minor units can be rendered for events. */
  async assetScale(code: string): Promise<number> {
    const scales = await this.catalogue();
    const scale = scales.get(code.toUpperCase());
    if (scale === undefined) throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown asset ${code}`);
    return scale;
  }

  /**
   * Assets a card may be denominated in. Fiat only — see `cards.service.ts`.
   *
   * `/internal/assets`, not the public `/assets`: this is a service-to-service
   * read and the public route is behind the user's bearer token, which a worker
   * posting an expiry release does not have.
   */
  async fiatAssets(): Promise<string[]> {
    const catalogue = await this.assets();
    return catalogue.filter((a) => a.type === 'fiat' && a.enabled !== false).map((a) => a.code);
  }

  private async assets(): Promise<Array<{ code: string; scale: number; type: string; enabled?: boolean }>> {
    const res = await this.fetch(`${API}/internal/assets`);
    if (!res.ok) {
      throw new ServiceUnavailableException(`Asset catalogue unavailable (${res.status})`);
    }
    const body = (await res.json()) as {
      data?: Array<{ code: string; scale: number; type: string; enabled?: boolean }>;
    };
    return body.data ?? [];
  }

  private async catalogue(): Promise<Map<string, number>> {
    if (this.assetScales) return this.assetScales;
    const list = await this.assets();
    this.assetScales = new Map(list.map((a) => [a.code.toUpperCase(), a.scale]));
    return this.assetScales;
  }

  private fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.env.MONEY_SERVICE_URL}${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        'x-internal-key': this.env.INTERNAL_API_KEY,
      },
    });
  }

  private async readError(res: Response): Promise<string> {
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      return body.error?.message ?? res.statusText;
    } catch {
      return res.statusText;
    }
  }
}
