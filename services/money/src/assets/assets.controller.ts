import { Controller, Get, Headers, UnauthorizedException } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { AssetsService } from './assets.service.js';
import { wholeList } from '../common/pagination.js';

@ApiTags('assets')
@ApiBearerAuth()
@Controller('assets')
export class AssetsController {
  constructor(private readonly assets: AssetsService) {}

  @Get()
  @ApiOperation({ summary: 'List all enabled assets with scale/symbol metadata' })
  async list() {
    // Fixed-size catalogue — returned whole, in the standard list envelope.
    return wholeList(await this.assets.list());
  }
}

/**
 * The same catalogue, for sibling services.
 *
 * `scale` is the reason this exists: any service that accepts an amount typed
 * by a human has to know how many decimals that asset has before it can convert
 * to minor units, and a second hard-coded scale table is how "1.00 KWD" quietly
 * becomes ten times the intended amount (KWD has three decimals, not two).
 */
@ApiTags('internal')
@Controller('internal/assets')
export class AssetsInternalController {
  constructor(private readonly assets: AssetsService) {}

  @Public()
  @SkipThrottle()
  @Get()
  @ApiOperation({ summary: 'Asset catalogue with scales (internal, service-to-service)' })
  async list(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return wholeList(await this.assets.list());
  }
}
