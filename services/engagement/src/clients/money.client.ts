import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toWireEntry, assertBalanced, type LedgerEntryInput } from '@finfusion/ledger-kit';
import { loadEngagementEnv } from '../config/env.js';

export interface PostEntryResult {
  entryId: string;
  replayed: boolean;
}

const API = '/api/v1';

export interface LedgerStatement {
  account: string;
  openingMinor: string;
  closingMinor: string;
  creditsMinor: string;
  debitsMinor: string;
  count: number;
  truncated: boolean;
  lines: Array<{ entryId: string; direction: 'DR' | 'CR'; amountMinor: string; type: string; metadata: unknown; createdAt: string }>;
}

export interface ActiveWalletsPage {
  data: Array<{ userId: string; asset: string }>;
  meta: { nextCursor: string | null; hasMore: boolean };
}

export interface WalletSummary {
  prefix: string;
  byType: Array<{ type: string; direction: 'DR' | 'CR'; totalMinor: string; count: number }>;
  bySub: Array<{ sub: string; balanceMinor: string; firstAt: string }>;
}

/**
 * The engagement service's only route to the ledger — the client the merchant,
 * card and payments services use.
 *
 * Every movement is one of S31–S42 through `POST /internal/ledger/entries`, which
 * re-checks balance, positivity and the I4 overdraft guard. That guard is what
 * makes "the agent's float cannot cover this cash-in" a 422 from the ledger
 * rather than a negative balance, and the service treats the 422 as an answer
 * (`INSUFFICIENT_FUNDS`), not an outage.
 */
@Injectable()
export class MoneyClient {
  private readonly env = loadEngagementEnv();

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
    if (res.status === 400) throw new DomainError(ErrorCode.VALIDATION_ERROR, `ledger rejected the entry: ${detail}`);
    throw new ServiceUnavailableException(`Ledger unavailable (${res.status}): ${detail}`);
  }

  /** Signed, CR-positive balance of one account, in minor units. */
  async balance(accountCode: string): Promise<bigint> {
    const res = await this.fetch(`${API}/internal/ledger/balance?account=${encodeURIComponent(accountCode)}`);
    if (!res.ok) throw new ServiceUnavailableException(`Ledger balance unavailable (${res.status})`);
    const body = (await res.json()) as { balanceMinor: string };
    return BigInt(body.balanceMinor);
  }

  private readonly scales = new Map<string, number>();

  /** An asset's decimal places, from the money service's catalogue (cached: it does not change). */
  async assetScale(asset: string): Promise<number> {
    const known = this.scales.get(asset);
    if (known !== undefined) return known;
    const res = await this.fetch(`${API}/internal/assets`);
    if (!res.ok) throw new ServiceUnavailableException(`Asset catalogue unavailable (${res.status})`);
    const body = (await res.json()) as { data?: Array<{ code: string; scale: number }> };
    for (const a of body.data ?? []) this.scales.set(a.code, a.scale);
    const scale = this.scales.get(asset);
    if (scale === undefined) throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown asset ${asset}`, [{ field: 'asset', issue: 'unknown_asset' }]);
    return scale;
  }

  /** One account over a period: opening, the postings, closing (P7.4). */
  async statement(account: string, from: Date, to: Date): Promise<LedgerStatement> {
    const q = `account=${encodeURIComponent(account)}&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
    const res = await this.fetch(`${API}/internal/ledger/statement?${q}`);
    if (!res.ok) throw new ServiceUnavailableException(`Ledger statement unavailable (${res.status})`);
    return (await res.json()) as LedgerStatement;
  }

  /** One person's wallet in one asset across its sub-accounts (P7.4). */
  async walletSummary(userId: string, asset: string, from: Date, to: Date): Promise<WalletSummary> {
    const prefix = `LIABILITY:USER:${userId}:${asset}:`;
    const q = `prefix=${encodeURIComponent(prefix)}&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
    const res = await this.fetch(`${API}/internal/ledger/wallet-summary?${q}`);
    if (!res.ok) throw new ServiceUnavailableException(`Ledger summary unavailable (${res.status})`);
    return (await res.json()) as WalletSummary;
  }

  /** Whose wallets moved in `[from, to)` — one page, keyset on `after` (the monthly statement run). */
  async activeWallets(from: Date, to: Date, after: string | null, limit: number): Promise<ActiveWalletsPage> {
    const q = `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}&limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const res = await this.fetch(`${API}/internal/ledger/active-wallets?${q}`);
    if (!res.ok) throw new ServiceUnavailableException(`Ledger active wallets unavailable (${res.status})`);
    return (await res.json()) as ActiveWalletsPage;
  }

  private fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.env.MONEY_SERVICE_URL}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), 'x-internal-key': this.env.INTERNAL_API_KEY },
      signal: AbortSignal.timeout(10_000),
    });
  }

  private async readError(res: Response): Promise<string> {
    try {
      const body = (await res.json()) as { error?: { message?: string }; message?: string };
      return body.error?.message ?? body.message ?? res.statusText;
    } catch {
      return res.statusText;
    }
  }
}
