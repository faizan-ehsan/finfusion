import { Controller, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { SchedulesService } from './schedules.service.js';

/**
 * Runs due schedules on demand.
 *
 * Exists so tests and verification scripts do not have to sleep through a tick
 * interval to assert on the outcome, and so an operator can force a catch-up
 * after an outage without waiting.
 *
 * `now` is deliberately not a parameter. A caller who could claim it was next
 * month would fire a year of a monthly schedule in one request — every
 * occurrence duly claimed, each exactly once, and the account drained
 * correctly. Exactly-once is not the same as safe.
 */
@ApiTags('internal')
@Controller('internal/scheduler')
export class SchedulerInternalController {
  constructor(private readonly schedules: SchedulesService) {}

  @Public()
  @SkipThrottle()
  @Post('run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run every schedule that is due now (internal)' })
  async run(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.schedules.runDue();
  }
}
