import { auditLog } from '../db/schema.js';
import type { Executor } from '../db/executor.js';

/** Who acted: a signed-in team member, an API key, or this service's own jobs. */
export type Actor =
  | { kind: 'user'; id: string }
  | { kind: 'api_key'; id: string }
  | { kind: 'system' };

export const SYSTEM: Actor = { kind: 'system' };

/**
 * Appends one audit row (P06 §Security). Takes the caller's transaction so the
 * record of a change and the change commit or roll back together — an audit
 * trail that mentions things that never happened is worse than a short one.
 *
 * `detail` must never carry a secret: API-key values, signing secrets and
 * document contents are recorded by id, not by value.
 */
export async function audit(
  tx: Executor,
  merchantId: string,
  actor: Actor,
  action: string,
  target: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await tx.insert(auditLog).values({
    merchantId,
    actorKind: actor.kind,
    actorId: actor.kind === 'system' ? null : actor.id,
    action,
    target,
    detail,
  });
}
