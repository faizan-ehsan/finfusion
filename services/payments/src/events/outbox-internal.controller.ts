import { Controller, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { OutboxRelay } from './outbox.relay.js';

/**
 * Drives the outbox relay on demand.
 *
 * ## Why this exists, and why its absence was a real gap
 *
 * Every other timed worker in this service has one — rail, payouts, receipts,
 * scheduler, auto-pay, vouchers, savings — precisely so a verification script
 * or an operator need not wait out a tick. The relay, which is the worker that
 * turns *every* event into a notification, a receipt and a round-up, did not.
 *
 * That showed up as a flaky live check. P4.8's walk sends a payment, then waits
 * for the round-up the relay performs. The relay claims fifty rows a tick in
 * `created_at` order, and the shared database had 2,698 rows queued from
 * integration runs — so the walk's own event was roughly four minutes back and
 * "the round-up never arrived" was the report. The round-up was correct; the
 * relay was simply busy with somebody else's backlog.
 *
 * A worker whose progress cannot be forced is a worker no script can verify,
 * and the answer that suggests itself — sleeping longer — is how a flaky check
 * becomes a check nobody trusts.
 *
 * ## It takes no arguments, deliberately
 *
 * Not even a batch size. The relay's ordering, batch size and retry spacing are
 * the properties under test everywhere else; a route that let a caller change
 * them would be verifying a configuration that never runs in production.
 */
@ApiTags('internal')
@Controller('internal/outbox')
export class OutboxInternalController {
  constructor(private readonly relay: OutboxRelay) {}

  @Public()
  @SkipThrottle()
  @Post('drain')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run one relay pass and report what is left (internal)' })
  async drain(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');

    await this.relay.drainOnce();
    // Returned so a caller can loop until it reaches zero rather than guessing
    // how many passes a backlog needs.
    return this.relay.backlog();
  }
}
