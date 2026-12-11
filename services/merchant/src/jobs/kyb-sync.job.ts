import {
  Injectable,
  Inject,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { AdvisoryLock } from '@finfusion/persistence';
import { DB, type MerchantDb } from '../db/db.module.js';
import { loadMerchantEnv } from '../config/env.js';
import { MerchantsService, kybStatusFor } from '../merchants/merchants.service.js';
import { KycClient } from '../clients/kyc.client.js';
import { TeamService } from '../team/team.service.js';
import { MerchantMetrics } from '../metrics/merchant.metrics.js';
import { ApiKeysService } from '../api-keys/api-keys.service.js';

const LEADER_LOCK_KEY = 0x0606_0001;
const BATCH = 25;

/**
 * Brings merchants waiting on a KYB reviewer up to date, and lapses old
 * invitations.
 *
 * ## Why poll, rather than have identity-kyc call us
 *
 * identity-kyc is core identity; the merchant suite is a product built on it.
 * A callback from the core to the product would make identity-kyc know about
 * merchants and fail its decision when this service is down. Polling keeps the
 * dependency pointing one way, and the owner also triggers a sync by opening
 * the verification page (`MerchantsService.kyb`), so a decision is visible the
 * moment anyone looks — the tick only matters for the notification.
 *
 * ## The lock is an optimisation; `applyCase` is the correctness
 *
 * Its write is conditional on the status it read, so the job and a page load
 * racing produce one transition and one event, not two. The lock only stops
 * several instances doing the same reads.
 */
@Injectable()
export class KybSyncJob implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KybSyncJob.name);
  private readonly env = loadMerchantEnv();
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly lock = new AdvisoryLock(() => this.handle.client, LEADER_LOCK_KEY);
  private readonly warned = new Set<string>();

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly merchants: MerchantsService,
    private readonly kyc: KycClient,
    private readonly team: TeamService,
    private readonly metrics: MerchantMetrics,
    private readonly apiKeys: ApiKeysService,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), this.env.MERCHANT_TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let holdsLock = false;
    try {
      holdsLock = await this.lock.tryAcquire();
      if (!holdsLock) return;
      await this.runOnce();
    } catch (e) {
      this.logger.warn(`kyb sync tick failed: ${(e as Error).message}`);
    } finally {
      if (holdsLock) await this.lock.release().catch(() => undefined);
      this.running = false;
    }
  }

  /** One pass. Public so the integration suite can drive it without a timer. */
  async runOnce(): Promise<{ checked: number; changed: number; expiredInvites: number; sweptNonces: number }> {
    let changed = 0;
    const waiting = await this.merchants.awaitingDecision(BATCH);
    for (const merchant of waiting) {
      if (!merchant.kybCaseId) continue;
      try {
        const kase = await this.kyc.getCase(merchant.kybCaseId);
        if (kybStatusFor(kase.status) === merchant.kybStatus) continue;
        const updated = await this.merchants.applyCase(merchant, kase);
        if (updated) {
          changed++;
          this.metrics.kybDecisions.inc({ status: updated.kybStatus });
        }
      } catch (e) {
        // One unreachable case must not stop the rest of the batch. Warned once
        // per merchant per process: a case that cannot be found is a standing
        // condition, not news on every tick, and repeating it would bury the
        // warning that is.
        if (!this.warned.has(merchant.id)) {
          this.warned.add(merchant.id);
          this.logger.warn(`kyb sync for merchant ${merchant.id} failed: ${(e as Error).message}`);
        }
      }
    }
    const expiredInvites = await this.team.expireInvites();
    // Housekeeping: nonces older than the timestamp window cannot be replayed
    // (the request would be stale), so remembering them only grows a table.
    const sweptNonces = await this.apiKeys.sweepNonces();
    return { checked: waiting.length, changed, expiredInvites, sweptNonces };
  }
}
