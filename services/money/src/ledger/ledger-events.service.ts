import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';

export interface LedgerEvent {
  topic: 'ledger.entry.posted';
  entryId: string;
  type: string;
  /** User ids touched by the entry, so clients can filter to their own. */
  userIds: string[];
  assets: string[];
  at: string;
}

/**
 * In-process pub/sub for ledger events (M02 §3 — live balance invalidation).
 * `postEntry` publishes here after commit; the SSE controller streams to
 * browsers so wallet queries can be invalidated the moment money moves.
 *
 * NOTE: single-instance only. When the service is scaled out this is replaced
 * by the outbox relay → Redpanda → fan-out (the outbox row is already written).
 */
@Injectable()
export class LedgerEventsService {
  private readonly stream = new Subject<LedgerEvent>();

  publish(event: LedgerEvent): void {
    this.stream.next(event);
  }

  asObservable() {
    return this.stream.asObservable();
  }
}
