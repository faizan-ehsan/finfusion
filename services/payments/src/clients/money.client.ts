import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { toWireEntry, assertBalanced, type LedgerEntryInput } from '@finfusion/ledger-kit';
import { TraceContext } from '@finfusion/platform';
import { loadPaymentsEnv } from '../config/env.js';

interface PostEntryResult {
  entryId: string;
  replayed: boolean;
}

/**
 * Every service mounts its routes under this prefix (`bootstrapService` sets it
 * globally, excluding only the health and metrics probes) — internal routes
 * included. They are kept off the public edge by omission from the gateway's
 * route table, not by living at a different path.
 */
const API = '/api/v1';

/**
 * The payments service's only route to the ledger.
 *
 * It never touches the money schema directly: every movement goes through
 * `POST /internal/ledger/entries`, which re-validates balance, positivity and
 * the overdraft guard. Bypassing it to "save a hop" would mean the invariants
 * only hold for movements the money service happens to originate.
 */
@Injectable()
export class MoneyClient {
  private readonly logger = new Logger(MoneyClient.name);
  private readonly env = loadPaymentsEnv();

  /** asset -> { usdPerMinorUnit as a rate snapshot, expiry } */
  private readonly rateCache = new Map<string, { usdMinorPerUnit: bigint; unit: bigint; expiresAt: number }>();

  /** asset code -> decimal places. Fetched once; scales do not change. */
  private assetScales: Map<string, number> | null = null;

  /**
   * Posts a balanced entry. Idempotent: the same key returns the original
   * entry with `replayed: true` rather than posting twice.
   */
  async postEntry(entry: LedgerEntryInput): Promise<PostEntryResult> {
    // Cheap local check first — a template bug should surface as a stack trace
    // here, not as an opaque 400 from another service.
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

    // 422 from the ledger is a business outcome (no funds), not an outage —
    // translate it so the caller returns the documented error code instead of
    // a 500 that looks like the platform broke.
    if (res.status === 422) {
      throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, detail);
    }
    if (res.status === 400) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `ledger rejected the entry: ${detail}`);
    }
    throw new ServiceUnavailableException(`Ledger unavailable (${res.status}): ${detail}`);
  }

  /**
   * Values an amount in USD cents, for limit and step-up decisions.
   *
   * Cached per asset for `FX_RATE_CACHE_SECONDS`, keyed on a *unit* amount so
   * one cached rate serves every send of that asset. The cache stores the value
   * of a large unit rather than the rate string so that scaling back down is
   * integer arithmetic — no float ever touches a limit decision.
   */
  async usdValueMinor(asset: string, amountMinor: bigint): Promise<bigint> {
    if (asset === 'USD') return amountMinor;
    if (amountMinor === 0n) return 0n;

    const cached = this.rateCache.get(asset);
    if (cached && cached.expiresAt > Date.now()) {
      return (amountMinor * cached.usdMinorPerUnit) / cached.unit;
    }

    // Ask for the value of a large round unit so the returned integer keeps
    // plenty of significant digits even for assets worth a fraction of a cent.
    const unit = 10n ** 12n;
    const res = await this.fetch(
      `${API}/internal/fx/usd-value?asset=${encodeURIComponent(asset)}&amountMinor=${unit}`,
      { method: 'GET' },
    );
    if (!res.ok) {
      throw new ServiceUnavailableException(
        `Cannot value ${asset} in USD (${res.status}): ${await this.readError(res)}`,
      );
    }
    const body = (await res.json()) as { usdMinor: string };
    const usdMinorPerUnit = BigInt(body.usdMinor);
    this.rateCache.set(asset, {
      usdMinorPerUnit,
      unit,
      expiresAt: Date.now() + this.env.FX_RATE_CACHE_SECONDS * 1000,
    });
    return (amountMinor * usdMinorPerUnit) / unit;
  }

  /**
   * The balance of a savings pocket, read from the ledger.
   *
   * There is deliberately no balance column in `savings_pockets`: the pocket's
   * money lives in `LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId>` and nowhere
   * else. A local copy would be a second answer to the same question, and the
   * two would disagree the first time a posting succeeded and an UPDATE did not.
   *
   * The ledger reports CR-positive, which for a user liability account is the
   * direction that means "the platform owes them this much" — so the number
   * comes back positive for a pocket with money in it.
   */
  async savingsBalanceMinor(userId: string, asset: string, pocketId: string): Promise<bigint> {
    const account = `LIABILITY:USER:${userId}:${asset}:SAVINGS:${pocketId}`;
    const res = await this.fetch(
      `${API}/internal/ledger/balance?account=${encodeURIComponent(account)}`,
      { method: 'GET' },
    );

    if (!res.ok) {
      throw new ServiceUnavailableException(
        `Cannot read the pocket balance (${res.status}): ${await this.readError(res)}`,
      );
    }
    const body = (await res.json()) as { balanceMinor: string };
    return BigInt(body.balanceMinor);
  }

  /**
   * Decimal places for an asset, from the money service's registry.
   *
   * Cached for the process lifetime: an asset's scale is a property of the
   * currency itself (JPY has had zero decimals for as long as there has been a
   * yen), so it cannot go stale in a way that matters. Getting this wrong is
   * how "1.00 KWD" silently becomes ten times the intended amount, which is why
   * it is fetched rather than hard-coded a second time here.
   */
  async assetScale(code: string): Promise<number> {
    const catalogue = await this.catalogue();
    const scale = catalogue.get(code);
    if (scale === undefined) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, `Unknown or disabled asset: ${code}`, [
        { field: 'asset', issue: 'unknown_asset' },
      ]);
    }
    return scale;
  }

  private async catalogue(): Promise<Map<string, number>> {
    if (this.assetScales) return this.assetScales;
    const res = await this.fetch(`${API}/internal/assets`, { method: 'GET' });
    if (!res.ok) {
      throw new ServiceUnavailableException(`Asset catalogue unavailable (${res.status})`);
    }
    const body = (await res.json()) as { data: Array<{ code: string; scale: number }> };
    this.assetScales = new Map(body.data.map((a) => [a.code, a.scale]));
    return this.assetScales;
  }

  /** Visible for tests: drops cached rates and scales so a spec can control both. */
  clearCaches(): void {
    this.rateCache.clear();
    this.assetScales = null;
  }

  private fetch(path: string, init: RequestInit): Promise<Response> {
    const traceId = TraceContext.get()?.traceId;
    return fetch(`${this.env.MONEY_SERVICE_URL}${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        'x-internal-key': this.env.INTERNAL_API_KEY,
        ...(traceId ? { 'x-trace-id': traceId } : {}),
      },
    }).catch((e: unknown) => {
      this.logger.error(`money service unreachable: ${(e as Error).message}`);
      throw new ServiceUnavailableException('Ledger unavailable');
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
