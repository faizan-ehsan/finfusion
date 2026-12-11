import { baseEnvSchema, defineEnv } from '@finfusion/config';
import { z } from 'zod';

export const cardEnvSchema = baseEnvSchema.extend({
  DATABASE_URL: z.string().url(),
  DB_SCHEMA: z.string().default('cards'),
  JWT_PUBLIC_KEY: z.string().min(1),
  CARD_SERVICE_PORT: z.coerce.number().int().positive().default(3008),

  MONEY_SERVICE_URL: z.string().url().default('http://localhost:3006'),
  NOTIFICATION_SERVICE_URL: z.string().url().default('http://localhost:3005'),
  /** The activity feed's second sink for card events (M06 — closes the P5.11 gap). */
  PAYMENTS_SERVICE_URL: z.string().url().default('http://localhost:3007'),
  /** Where a cardholder's chargeback at a FinFusion merchant opens a dispute (P6.8). */
  MERCHANT_SERVICE_URL: z.string().url().default('http://localhost:3009'),

  /**
   * Shared secret for service-to-service routes (`/internal/*`).
   *
   * The same default every other service carries, so a sandbox starts without
   * ceremony. `/internal/assets` and `/internal/ledger/entries` are both behind
   * it, and a worker releasing an expired authorization has no user token to
   * present.
   */
  INTERNAL_API_KEY: z.string().min(8).default('dev-internal-key'),

  /**
   * The vault's data-encryption key, hex, 32 bytes (AES-256).
   *
   * A default exists so the sandbox starts without ceremony, and it is a
   * **development** key in every sense: it is in the repository, so anything
   * encrypted under it is encrypted against a casual reader and nobody else.
   * That is the honest security property of a sandbox vault and the ADR says so
   * rather than implying more.
   *
   * What the default must not do is hide its own absence. `ADR-012` explains why
   * the key is validated for length here instead of being padded or hashed into
   * shape: a short key silently stretched is a weak key that reports as strong,
   * and the only moment anyone would find out is the moment it matters.
   */
  CARD_VAULT_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'CARD_VAULT_KEY must be 64 hex characters (32 bytes) for AES-256')
    .default('4f6b2d1a9c3e5807b1d4f2a6c8e0937512ab34cd56ef7801923a4b5c6d7e8f90'),

  /**
   * How long an authorization may sit uncaptured before it is released.
   *
   * Seven days is the card-industry norm for a purchase authorization and the
   * number matters to the user, not just to us: it is how long their money stays
   * held after a merchant abandons a checkout.
   */
  CARD_AUTH_EXPIRY_HOURS: z.coerce.number().int().positive().default(168),

  /** 3DS challenge lifetime and attempt budget. */
  CARD_3DS_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  CARD_3DS_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).default(3),

  /** How often the worker releases expired authorizations. */
  CARD_TICK_MS: z.coerce.number().int().positive().default(15000),

  /**
   * The card network simulator — the feature flag the Shared Context Block asks
   * for on "risky features" (P5.11).
   *
   * The simulator is the riskiest thing this service exposes: `/card-network/*`
   * lets a signed-in cardholder play merchant against their own card, and the
   * 3-D Secure path hands a one-time code back to its own challenger. Both are
   * right for a sandbox and wrong anywhere else. Off, the network routes and
   * the sandbox wallet tap answer 404 as if they did not exist, and no response
   * carries a `demoCode`. The cardholder side — cards, controls, 3-D Secure
   * answers, wallets — is unaffected.
   *
   * On by default because this *is* a sandbox; ADR-013 records why it is a
   * flag rather than a separate deployable.
   */
  CARD_NETWORK_SIMULATOR_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
});

export type CardEnv = z.infer<typeof cardEnvSchema>;

export function loadCardEnv(): CardEnv {
  return defineEnv(cardEnvSchema);
}
