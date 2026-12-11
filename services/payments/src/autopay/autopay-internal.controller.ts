import { Controller, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { AutopayService } from './autopay.service.js';

/**
 * Runs auto-pay and bill reminders on demand.
 *
 * The same reasons rails and the scheduler have one: verification scripts
 * should not sleep through a tick to assert on the outcome, and an operator
 * should be able to force a catch-up after an outage rather than wait for the
 * next interval — which for auto-pay is hours, not seconds.
 *
 * Split into two endpoints rather than mirroring the job's single tick, because
 * the two answer different questions when something has gone wrong: "did the
 * rules run" and "did anybody get told". A combined endpoint would make a
 * reminder failure look like a payment failure.
 *
 * ## `now` is deliberately not a parameter, on either endpoint
 *
 * For payments the argument is the scheduler's: a caller who could claim it was
 * next month would fire a year of billing periods in one request — each duly
 * claimed, each paid exactly once, and the account drained correctly.
 * Exactly-once is not the same as safe.
 *
 * For reminders the argument is different but no weaker. A fabricated `now`
 * would send a real person a real message about a billing period that has not
 * happened, quoting an amount the biller has not issued. The unique index would
 * cheerfully record that it had been sent, and the correct reminder would then
 * never go out.
 */
@ApiTags('internal')
@Controller('internal/autopay')
export class AutopayInternalController {
  constructor(private readonly autopay: AutopayService) {}

  private assertInternal(key?: string): void {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
  }

  @Public()
  @SkipThrottle()
  @Post('run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Examine every auto-pay rule that is due now (internal)' })
  async run(@Headers('x-internal-key') key?: string) {
    this.assertInternal(key);
    return this.autopay.runDue();
  }

  @Public()
  @SkipThrottle()
  @Post('reminders')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send due bill reminders now (internal)' })
  async reminders(@Headers('x-internal-key') key?: string) {
    this.assertInternal(key);
    return { sent: await this.autopay.sendDueReminders() };
  }
}
