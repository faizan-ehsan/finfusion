import { Injectable, Logger } from '@nestjs/common';
import { buildEvent, Topics, type EventEnvelope } from '@finfusion/events';
import { TraceContext } from '@finfusion/platform';

/**
 * Publishes domain events. Phase 1 uses a log adapter (via the transactional
 * outbox pattern conceptually); Phase 2+ wires the real Kafka producer behind
 * this same interface. `kyc.approved` is consumed by the ledger (demo funding).
 */
@Injectable()
export class EventPublisher {
  private readonly logger = new Logger('Events');

  async kycApproved(userId: string, tier: string, caseId: string): Promise<void> {
    const evt = buildEvent({
      type: Topics.identity.kycApproved,
      aggregateId: userId,
      traceId: TraceContext.traceId(),
      payload: { userId, tier, caseId },
    });
    this.emit(evt);
  }

  async kycRejected(userId: string, caseId: string, reason: string): Promise<void> {
    const evt = buildEvent({
      type: Topics.identity.kycRejected,
      aggregateId: userId,
      traceId: TraceContext.traceId(),
      payload: { userId, caseId, reason },
    });
    this.emit(evt);
  }

  private emit(evt: EventEnvelope): void {
    this.logger.log(`event ${evt.type} → ${JSON.stringify(evt.payload)}`);
  }
}
