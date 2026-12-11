import { Controller, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { TransfersService } from './transfers.service.js';

/**
 * The seam a real bank rail would call back on.
 *
 * Today the simulator drives itself from a timer, but the *entry point* exists
 * and does the same thing a webhook would: ask the machine to advance whatever
 * is due. Verification scripts and tests use it too, so neither has to sleep
 * through a wire's ETA to assert on the outcome — a test that waits twelve
 * seconds is a test people stop running.
 */
@ApiTags('internal')
@Controller('internal/rails')
export class RailInternalController {
  constructor(private readonly transfers: TransfersService) {}

  @Public()
  @SkipThrottle()
  @Post('advance')
  @HttpCode(200)
  @ApiOperation({ summary: 'Advance every transfer whose time has come (internal)' })
  async advance(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    // `now` is deliberately not caller-supplied: letting a caller claim it is
    // next week would settle every pending wire on demand, which is a rail
    // simulator with a "steal the money" button.
    return { advanced: await this.transfers.advanceDue() };
  }
}
