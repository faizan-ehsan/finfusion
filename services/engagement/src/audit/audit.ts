import { auditLog } from '../db/schema.js';
import type { Executor } from '../db/executor.js';

/** Who acted: a person acting for themselves, a platform reviewer, or this service's jobs. */
export type Actor = { kind: 'user'; id: string } | { kind: 'reviewer'; id: string } | { kind: 'system' };

export const SYSTEM: Actor = { kind: 'system' };

/**
 * Appends one audit row (P07 §Security "audit"), in the caller's transaction,
 * so the record of a change and the change commit or roll back together.
 *
 * `detail` never carries a secret or a document's content — by id, not by value.
 */
export async function audit(
  tx: Executor,
  subject: { kind: 'agent' | 'campaign' | 'loan' | 'user'; id: string | null },
  actor: Actor,
  action: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await tx.insert(auditLog).values({
    subjectKind: subject.kind,
    subjectId: subject.id,
    actorKind: actor.kind,
    actorId: actor.kind === 'system' ? null : actor.id,
    action,
    detail,
  });
}
