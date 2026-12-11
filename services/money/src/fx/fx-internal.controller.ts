import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { FxService } from './fx.service.js';

/**
 * Valuation for sibling services (M03 onward).
 *
 * Limits, step-up thresholds and velocity caps are all expressed in USD so they
 * can be stated once rather than per asset — but only this service knows the
 * rate engine and the per-asset scales. Exposing valuation here keeps the
 * anchor table in exactly one place; a second copy in the payments service
 * would drift the moment either is edited.
 *
 * Internal-key guarded and off the public gateway prefix: it is not secret, but
 * it is not a user-facing endpoint either.
 */
@ApiTags('internal')
@Controller('internal/fx')
export class FxInternalController {
  constructor(private readonly fx: FxService) {}

  @Public()
  @SkipThrottle()
  @Get('usd-value')
  @ApiOperation({ summary: 'Value an amount in USD minor units at the mid rate (internal)' })
  @ApiQuery({ name: 'asset', example: 'PKR' })
  @ApiQuery({ name: 'amountMinor', example: '100000', description: 'Integer minor units' })
  async usdValue(
    @Query('asset') asset?: string,
    @Query('amountMinor') amountMinor?: string,
    @Headers('x-internal-key') key?: string,
  ) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    if (!asset) throw new BadRequestException('asset query parameter is required');
    if (!amountMinor || !/^\d+$/.test(amountMinor)) {
      throw new BadRequestException('amountMinor must be a non-negative integer string');
    }
    const usdMinor = await this.fx.usdValueMinor(asset.toUpperCase(), BigInt(amountMinor));
    return { asset: asset.toUpperCase(), amountMinor, usdMinor: usdMinor.toString() };
  }
}
