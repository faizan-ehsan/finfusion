import { Controller, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { VouchersService } from './vouchers.service.js';

/**
 * Sweeps expired vouchers on demand.
 *
 * The same reason the rail, scheduler and auto-pay internals exist, and more
 * pressing here than for any of them: this job's interval is an *hour*, so a
 * verification script or an operator checking the books after an incident would
 * otherwise have to wait one out.
 *
 * `now` is not a parameter, for the reason it is not one on the other three. A
 * caller who could claim it was next year would expire every outstanding
 * voucher in the system and refund them all — each correctly, each exactly
 * once, and every unused gift in the platform destroyed. Exactly-once is not
 * the same as safe.
 */
@ApiTags('internal')
@Controller('internal/vouchers')
export class VouchersInternalController {
  constructor(private readonly vouchers: VouchersService) {}

  @Public()
  @SkipThrottle()
  @Post('expire')
  @HttpCode(200)
  @ApiOperation({ summary: 'Expire vouchers past their date and refund buyers (internal)' })
  async expire(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.vouchers.expireDue();
  }
}
