import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { ApiKeyGuard, CurrentApiKey, RequiresApiPermission } from '../api-keys/api-key.guard.js';
import type { ApiPrincipal } from '../api-keys/api-keys.service.js';
import { SettlementService } from './settlement.service.js';

/**
 * Settlement on the merchant server API (P06 §API: `GET /settlements`): a
 * business's own books can pull each run, its lines and the balance, and
 * reconcile them against the payments it recorded. Read-only — money leaves a
 * business only from the portal, by its owner, confirmed with step-up.
 */
@ApiTags('merchant-api')
@ApiHeader({ name: 'X-FF-Key', required: true })
@ApiHeader({ name: 'X-FF-Timestamp', required: true })
@ApiHeader({ name: 'X-FF-Nonce', required: true })
@ApiHeader({ name: 'X-FF-Signature', required: true })
@Public()
@SkipThrottle()
@UseGuards(ApiKeyGuard)
@Controller('merchant-api')
export class SettlementsApiController {
  constructor(private readonly settlement: SettlementService) {}

  @Get('settlements')
  @RequiresApiPermission('settlements:read')
  @ApiOperation({ summary: 'Settlement runs, newest first' })
  list(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('status') status?: string,
    @Query('asset') asset?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.settlement.list(key.merchant.id, key.mode, { status, asset, limit, cursor });
  }

  @Get('settlements/:id')
  @RequiresApiPermission('settlements:read')
  @ApiOperation({ summary: 'One run with the payments it settled, the reserves it released and the debts it repaid' })
  get(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.settlement.get(key.merchant.id, key.mode, id);
  }

  @Get('balance')
  @RequiresApiPermission('settlements:read')
  @ApiOperation({ summary: 'The balance per currency, with what settles next' })
  balance(@CurrentApiKey() key: ApiPrincipal) {
    return this.settlement.balance(key.merchant.id, key.mode);
  }
}
