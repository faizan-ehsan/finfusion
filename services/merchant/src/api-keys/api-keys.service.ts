import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { DB, type MerchantDb } from '../db/db.module.js';
import { apiKeys, apiRequestNonces, merchants, type KeyMode } from '../db/schema.js';
import { MerchantAccess, type MerchantRow } from '../access/merchant-access.service.js';
import { audit } from '../audit/audit.js';
import { loadMerchantEnv } from '../config/env.js';
import { keyFromHex, open, randomBase62, seal } from '../crypto/secrets.js';
import { allowed, parseAllowlist } from './client-ip.js';
import { TOLERANCE_SECONDS, verifyRequest } from './signing.js';
import type { ApiPermission } from './api-permissions.js';
import type { CreateApiKeyDto, RotateApiKeyDto, UpdateApiKeyDto } from './api-keys.dto.js';

type KeyRow = typeof apiKeys.$inferSelect;

/** Keys per merchant, active or rotating. A backstop against a script creating keys in a loop. */
export const MAX_ACTIVE_KEYS = 20;

/** Who a signed request is acting as — attached to the request by `ApiKeyGuard`. */
export interface ApiPrincipal {
  apiKeyId: string;
  keyId: string;
  merchant: MerchantRow;
  mode: KeyMode;
  permissions: readonly ApiPermission[];
}

export interface SignedRequest {
  keyId: string | undefined;
  timestamp: string | undefined;
  nonce: string | undefined;
  signature: string | undefined;
  method: string;
  pathWithQuery: string;
  rawBody: Buffer | undefined;
  ip: string;
}

/** Why a request was refused — the guard turns each into a message a developer can act on. */
export type AuthFailure =
  | 'missing_key'
  | 'unknown_key'
  | 'revoked'
  | 'expired'
  | 'merchant_inactive'
  | 'live_not_enabled'
  | 'missing_signature'
  | 'malformed_timestamp'
  | 'malformed_nonce'
  | 'stale'
  | 'bad_signature'
  | 'replayed'
  | 'ip_not_allowed';

export class ApiAuthError extends Error {
  constructor(public readonly failure: AuthFailure) {
    super(failure);
  }
}

@Injectable()
export class ApiKeysService {
  private readonly key = keyFromHex(loadMerchantEnv().MERCHANT_SECRET_KEY);

  constructor(
    @Inject(DB) private readonly handle: MerchantDb,
    private readonly access: MerchantAccess,
  ) {}

  private get db() {
    return this.handle.db;
  }

  // --- The portal --------------------------------------------------------------

  async list(merchantId: string, userId: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.merchantId, merchantId))
      .orderBy(asc(apiKeys.createdAt));
    return rows.map((r) => this.shape(r));
  }

  /**
   * Issues a key and returns its secret **once**. A live key needs the business
   * verified (ADR-014 §7) and a recent step-up: its secret can move real money,
   * so creating one is treated like revealing a card number.
   */
  async create(merchantId: string, user: { sub: string; stepUp?: boolean }, dto: CreateApiKeyDto) {
    const { merchant } = await this.access.requireActive(merchantId, user.sub, 'developers:manage');
    this.assertModeAllowed(merchant, dto.mode, user);
    const allowlist = this.allowlist(dto.ipAllowlist ?? []);

    const [{ active }] = (await this.db
      .select({ active: sql<number>`count(*)::int` })
      .from(apiKeys)
      .where(and(eq(apiKeys.merchantId, merchantId), eq(apiKeys.status, 'active')))) as Array<{ active: number }>;
    if (active >= MAX_ACTIVE_KEYS) {
      throw new DomainError(ErrorCode.LIMIT_EXCEEDED, `A business may hold ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`);
    }

    const { row, secret } = await this.db.transaction(async (tx) => {
      const minted = this.mint(dto.mode);
      const [created] = await tx
        .insert(apiKeys)
        .values({
          merchantId,
          name: dto.name.trim(),
          mode: dto.mode,
          keyId: minted.keyId,
          ...minted.sealed,
          permissions: dto.permissions,
          ipAllowlist: allowlist,
          createdBy: user.sub,
        })
        .returning();
      await audit(tx, merchantId, { kind: 'user', id: user.sub }, 'api_key.created', created.id, {
        keyId: minted.keyId,
        mode: dto.mode,
        permissions: dto.permissions,
      });
      return { row: created, secret: minted.secret };
    });
    return { ...this.shape(row), secret };
  }

  async update(merchantId: string, userId: string, id: string, dto: UpdateApiKeyDto) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const row = await this.owned(merchantId, id);
    if (row.status !== 'active') throw new DomainError(ErrorCode.CONFLICT, 'A revoked key cannot be changed.');
    const patch = {
      ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
      ...(dto.permissions !== undefined ? { permissions: dto.permissions } : {}),
      ...(dto.ipAllowlist !== undefined ? { ipAllowlist: this.allowlist(dto.ipAllowlist) } : {}),
    };
    if (Object.keys(patch).length === 0) return this.shape(row);
    const updated = await this.db.transaction(async (tx) => {
      const [r] = await tx.update(apiKeys).set(patch).where(eq(apiKeys.id, id)).returning();
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'api_key.updated', id, { fields: Object.keys(patch) });
      return r;
    });
    return this.shape(updated);
  }

  /**
   * Replaces a key's secret. The new key keeps the name, mode, permissions and
   * allowlist; the old one keeps working for `graceHours` (default 24) so a
   * deploy is never a window where neither works — or stops at once when the
   * secret may have leaked.
   */
  async rotate(merchantId: string, user: { sub: string; stepUp?: boolean }, id: string, dto: RotateApiKeyDto) {
    const { merchant } = await this.access.requireActive(merchantId, user.sub, 'developers:manage');
    const old = await this.owned(merchantId, id);
    if (old.status !== 'active' || old.rotatedTo) {
      throw new DomainError(ErrorCode.CONFLICT, 'Only an active key that has not already been rotated can be rotated.');
    }
    this.assertModeAllowed(merchant, old.mode, user);
    const graceHours = dto.compromised ? 0 : (dto.graceHours ?? 24);

    const { row, secret } = await this.db.transaction(async (tx) => {
      const minted = this.mint(old.mode);
      const [created] = await tx
        .insert(apiKeys)
        .values({
          merchantId,
          name: old.name,
          mode: old.mode,
          keyId: minted.keyId,
          ...minted.sealed,
          permissions: old.permissions,
          ipAllowlist: old.ipAllowlist,
          createdBy: user.sub,
        })
        .returning();
      const retire = new Date(Date.now() + graceHours * 3_600_000);
      await tx
        .update(apiKeys)
        .set(
          graceHours === 0
            ? { rotatedTo: created.id, expiresAt: retire, status: 'revoked', revokedAt: retire }
            : { rotatedTo: created.id, expiresAt: retire },
        )
        .where(eq(apiKeys.id, old.id));
      await audit(tx, merchantId, { kind: 'user', id: user.sub }, 'api_key.rotated', created.id, {
        from: old.keyId,
        to: minted.keyId,
        graceHours,
        compromised: dto.compromised === true,
      });
      return { row: created, secret: minted.secret };
    });
    return { ...this.shape(row), secret };
  }

  /** Revokes at once. Reducing access never needs a step-up. */
  async revoke(merchantId: string, userId: string, id: string) {
    await this.access.require(merchantId, userId, 'developers:manage');
    const row = await this.owned(merchantId, id);
    if (row.status === 'revoked') return this.shape(row);
    const revoked = await this.db.transaction(async (tx) => {
      const [r] = await tx
        .update(apiKeys)
        .set({ status: 'revoked', revokedAt: new Date() })
        .where(eq(apiKeys.id, id))
        .returning();
      await audit(tx, merchantId, { kind: 'user', id: userId }, 'api_key.revoked', id, { keyId: row.keyId });
      return r;
    });
    return this.shape(revoked);
  }

  // --- The server API ---------------------------------------------------------------

  /**
   * Checks a signed request and returns who it is. Every refusal is an
   * `ApiAuthError` naming the reason; the guard decides how much of it to say.
   *
   * Order matters: the cheap refusals first, the signature before anything that
   * writes, and the replay check last — so an attacker with a wrong signature
   * cannot fill the replay table.
   */
  async authenticate(req: SignedRequest): Promise<ApiPrincipal> {
    if (!req.keyId) throw new ApiAuthError('missing_key');
    if (!/^ffk_(test|live)_[A-Za-z0-9]{24}$/.test(req.keyId)) throw new ApiAuthError('unknown_key');

    const [found] = await this.db
      .select({ key: apiKeys, merchant: merchants })
      .from(apiKeys)
      .innerJoin(merchants, eq(merchants.id, apiKeys.merchantId))
      .where(eq(apiKeys.keyId, req.keyId))
      .limit(1);
    if (!found) throw new ApiAuthError('unknown_key');
    const { key, merchant } = found;

    if (key.status === 'revoked') throw new ApiAuthError('revoked');
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) throw new ApiAuthError('expired');
    if (merchant.status !== 'active') throw new ApiAuthError('merchant_inactive');
    if (key.mode === 'live' && !merchant.liveEnabledAt) throw new ApiAuthError('live_not_enabled');

    const secret = open({ ciphertext: key.secretEnc, iv: key.secretIv, tag: key.secretTag }, this.key);
    const check = verifyRequest({
      secret,
      timestamp: req.timestamp,
      nonce: req.nonce,
      signatureHeader: req.signature,
      method: req.method,
      pathWithQuery: req.pathWithQuery,
      rawBody: req.rawBody,
    });
    if (!check.ok) {
      throw new ApiAuthError(
        check.reason === 'missing' ? 'missing_signature' : check.reason === 'mismatch' ? 'bad_signature' : check.reason,
      );
    }

    // After the signature, so only a correctly signed request is checked
    // against the allowlist — an unsigned probe learns nothing about it.
    if (!allowed(req.ip, key.ipAllowlist)) throw new ApiAuthError('ip_not_allowed');

    // The nonce, remembered per key for the window. Last among the checks so
    // only a correctly signed, allowed request can use one up.
    const seen = await this.db
      .insert(apiRequestNonces)
      .values({ nonceHash: createHash('sha256').update(`${key.id}:${req.nonce}`).digest('hex'), apiKeyId: key.id })
      .onConflictDoNothing()
      .returning({ hash: apiRequestNonces.nonceHash });
    if (seen.length === 0) throw new ApiAuthError('replayed');

    // Recorded at most once a minute per key, or when the address changes:
    // "last used" is for a person deciding whether a key is dead, and a write
    // on every request would double the load of every API call to say it.
    const stale = !key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000 || key.lastUsedIp !== req.ip;
    if (stale) {
      await this.db.update(apiKeys).set({ lastUsedAt: new Date(), lastUsedIp: req.ip }).where(eq(apiKeys.id, key.id));
    }

    return {
      apiKeyId: key.id,
      keyId: key.keyId,
      merchant,
      mode: key.mode,
      permissions: key.permissions as ApiPermission[],
    };
  }

  /** Drops nonces older than the timestamp window — a request that old is refused as stale anyway. */
  async sweepNonces(): Promise<number> {
    const cutoff = new Date(Date.now() - (TOLERANCE_SECONDS + 60) * 1000);
    const rows = await this.db
      .delete(apiRequestNonces)
      .where(lt(apiRequestNonces.seenAt, cutoff))
      .returning({ hash: apiRequestNonces.nonceHash });
    return rows.length;
  }

  // --- Helpers -----------------------------------------------------------------------

  private mint(mode: KeyMode) {
    const keyId = `ffk_${mode}_${randomBase62(24)}`;
    const secret = `ffs_${mode}_${randomBase62(40)}`;
    const sealed = seal(secret, this.key);
    return {
      keyId,
      secret,
      sealed: { secretEnc: sealed.ciphertext, secretIv: sealed.iv, secretTag: sealed.tag, secretLast4: secret.slice(-4) },
    };
  }

  private assertModeAllowed(merchant: MerchantRow, mode: KeyMode, user: { stepUp?: boolean }) {
    if (mode !== 'live') return;
    if (!merchant.liveEnabledAt) {
      throw new DomainError(ErrorCode.KYB_REQUIRED, 'Live keys are available once your business is verified.');
    }
    if (user.stepUp !== true) {
      throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'A live key can move real money: confirm it is you first.');
    }
  }

  private allowlist(entries: string[]): string[] {
    try {
      return parseAllowlist(entries).normalised;
    } catch (e) {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, (e as Error).message, [{ field: 'ipAllowlist', issue: 'invalid' }]);
    }
  }

  private async owned(merchantId: string, id: string): Promise<KeyRow> {
    const [row] = await this.db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.merchantId, merchantId)))
      .limit(1);
    if (!row) throw new DomainError(ErrorCode.NOT_FOUND, 'API key not found');
    return row;
  }

  /** Never the secret, never the ciphertext. */
  private shape(r: KeyRow) {
    const rotating = r.status === 'active' && r.expiresAt !== null && r.expiresAt.getTime() > Date.now();
    return {
      id: r.id,
      name: r.name,
      mode: r.mode,
      keyId: r.keyId,
      secretHint: `ffs_${r.mode}_…${r.secretLast4}`,
      permissions: r.permissions,
      ipAllowlist: r.ipAllowlist,
      status: r.status === 'active' && r.expiresAt && r.expiresAt.getTime() <= Date.now() ? 'expired' : rotating ? 'rotating' : r.status,
      expiresAt: r.expiresAt,
      rotatedTo: r.rotatedTo,
      createdAt: r.createdAt,
      revokedAt: r.revokedAt,
      lastUsedAt: r.lastUsedAt,
      lastUsedIp: r.lastUsedIp,
    };
  }
}
