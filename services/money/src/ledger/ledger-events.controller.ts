import { Controller, Sse, MessageEvent } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { map, filter, merge, interval } from 'rxjs';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { LedgerEventsService } from './ledger-events.service.js';

/**
 * Server-Sent Events stream of ledger activity for the signed-in user.
 * The web app subscribes and invalidates its wallet queries on each event, so
 * balances update the moment a posting lands (M02 §3).
 */
@ApiTags('ledger')
@ApiBearerAuth()
@Controller('ledger')
export class LedgerEventsController {
  constructor(private readonly events: LedgerEventsService) {}

  @Sse('stream')
  @ApiOperation({ summary: 'SSE stream of ledger.entry.posted events for this user' })
  stream(@CurrentUser() user: AuthUser) {
    const ledger$ = this.events.asObservable().pipe(
      filter((e) => e.userIds.includes(user.sub)),
      map((e): MessageEvent => ({ type: 'ledger.entry.posted', data: e })),
    );
    // Keep-alive so proxies don't close an idle connection.
    const ping$ = interval(25_000).pipe(
      map((): MessageEvent => ({ type: 'ping', data: { at: new Date().toISOString() } })),
    );
    return merge(ledger$, ping$);
  }
}
