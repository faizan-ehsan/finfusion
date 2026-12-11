import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toWireEntry, assertBalanced, type LedgerEntryInput } from '@finfusion/ledger-kit';
import { loadMerchantEnv } from '../config/env.js';

export interface PostEntryResult {
  entryId: string;
  replayed: boolean;
}

export interface AssetInfo {
  code: string;
  scale: number;
  type: string;
  enabled?: boolean;
}

const API = '/api/v1';

/**
 * The merchant service's only route to the ledger — the same client
 * card-issuing and payments use, extended with a balance read.
 *
 * It never touches the money schema: every movement is one of S21–S30 through
 * `POST /internal/ledger/entries`, which re-validates balance, positivity and
 * the I4 overdraft guard. That guard is what makes "the merchant cannot cover
 * this refund" a 422 from the ledger rather than a negative balance, and the
 * service treats the 422 as an answer, not an outage.
 */
@Injectable()
export class MoneyClient {
  private readonly env = loadMerchantEnv();
  private catalogueCache: { at: number; list: AssetInfo[] } | null = null;

  async postEntry(entry: LedgerEntryInput): Promise<PostEntryResult> {
    assertBalanced(entry);
    const res = await this.fetch(`${API}/internal/ledger/entries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': entry.idempotencyKey },
      body: JSON.stringify(toWireEntry(entry)),
    });
    if (res.ok) {
      const body = (await res.json()) as PostEntryResult;
      return { entryId: body.entryId, replayed: body.replayed };
    }
    const detail = await this.readError(res);
    if (res.status === 422) throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, detail);
    if (res.status === 400) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `ledger rejected the entry: ${detail}`);
    }
    throw new ServiceUnavailableException(`Ledger unavailable (${res.status}): ${detail}`);
  }

  /** Signed, CR-positive balance of one account, in minor units. */
  async balance(accountCode: string): Promise<bigint> {
    const res = await this.fetch(`${API}/internal/ledger/balance?account=${encodeURIComponent(accountCode)}`);
    if (!res.ok) throw new ServiceUnavailableException(`Ledger balance unavailable (${res.status})`);
    const body = (await res.json()) as { balanceMinor: string };
    return BigInt(body.balanceMinor);
  }

  /** Decimal places for an asset — every major/minor conversion goes through this. */
  async assetScale(code: string): Promise<number> {
    const asset = (await this.assets()).find((a) => a.code.toUpperCase() === code.toUpperCase());
    if (!asset) throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown asset ${code}`);
    return asset.scale;
  }

  /**
   * Fiat assets a merchant may price in. Fiat only in M06: the card network
   * issues fiat cards (ADR-012), and a crypto-priced checkout needs the
   * exchange (M08) to mean anything.
   */
  async fiatAssets(): Promise<string[]> {
    return (await this.assets())
      .filter((a) => a.type === 'fiat' && a.enabled !== false)
      .map((a) => a.code.toUpperCase());
  }

  /**
   * The asset catalogue, cached for a minute. Every money path reads a scale,
   * and a network round trip per checkout for a table that changes when an
   * operator edits it would be most of the 200 ms budget M06 §1 sets.
   */
  private async assets(): Promise<AssetInfo[]> {
    if (this.catalogueCache && Date.now() - this.catalogueCache.at < 60_000) return this.catalogueCache.list;
    const res = await this.fetch(`${API}/internal/assets`);
    if (!res.ok) throw new ServiceUnavailableException(`Asset catalogue unavailable (${res.status})`);
    const body = (await res.json()) as { data?: AssetInfo[] };
    this.catalogueCache = { at: Date.now(), list: body.data ?? [] };
    return this.catalogueCache.list;
  }

  private fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.env.MONEY_SERVICE_URL}${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        'x-internal-key': this.env.INTERNAL_API_KEY,
      },
      signal: AbortSignal.timeout(10_000),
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
