import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { ApiKeyGuard, CurrentApiKey, RequiresApiPermission } from '../api-keys/api-key.guard.js';
import type { ApiPrincipal } from '../api-keys/api-keys.service.js';
import { ApiIdempotencyService } from '../acquiring/idempotency.service.js';
import { SubscriptionsService, type SubscriptionActor } from './subscriptions.service.js';
import { CancelSubscriptionDto, ChangeSubscriptionDto, CreateSubscriptionDto, PlanDto } from './subscriptions.dto.js';

function actor(key: ApiPrincipal): SubscriptionActor {
  return { kind: 'api_key', id: key.apiKeyId };
}

/**
 * Subscriptions on the merchant server API (P06 §API: `POST /subscriptions`):
 * a business's own system defines plans, subscribes customers — at once on a
 * method they saved at a checkout, or by a link — changes and cancels them.
 * Every route acts in the key's mode and needs the key permission it names.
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
export class SubscriptionsApiController {
  constructor(
    private readonly subs: SubscriptionsService,
    private readonly idempotency: ApiIdempotencyService,
  ) {}

  @Get('plans')
  @RequiresApiPermission('subscriptions:read')
  @ApiOperation({ summary: 'Plans, newest first' })
  plans(@CurrentApiKey() key: ApiPrincipal, @Query('active') active?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.subs.listPlans(key.merchant.id, key.mode, { active, limit, cursor });
  }

  @Post('plans')
  @RequiresApiPermission('subscriptions:write')
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiOperation({ summary: 'Create a plan' })
  createPlan(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: PlanDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'plans.create' },
      idem,
      dto,
      () => this.subs.createPlan(key.merchant, key.mode, actor(key), { ...dto }),
      { required: false },
    );
  }

  @Get('plans/:id')
  @RequiresApiPermission('subscriptions:read')
  @ApiOperation({ summary: 'One plan' })
  plan(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.subs.getPlan(key.merchant.id, key.mode, id);
  }

  @Post('subscriptions')
  @RequiresApiPermission('subscriptions:write')
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'A retry with the same key and body returns the first answer' })
  @ApiOperation({ summary: 'Subscribe a customer — with mandateId it starts at once; otherwise send them its url' })
  create(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: CreateSubscriptionDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'subscriptions.create' },
      idem,
      dto,
      () => this.subs.create(key.merchant, key.mode, actor(key), { ...dto }),
      { required: false },
    );
  }

  @Get('subscriptions')
  @RequiresApiPermission('subscriptions:read')
  @ApiOperation({ summary: 'Subscriptions, newest first' })
  list(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('status') status?: string,
    @Query('planId') planId?: string,
    @Query('customerId') customerId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.subs.list(key.merchant.id, key.mode, { status, planId, customerId, limit, cursor });
  }

  @Get('subscriptions/:id')
  @RequiresApiPermission('subscriptions:read')
  @ApiOperation({ summary: 'One subscription with its bills, payments and timeline' })
  get(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.subs.get(key.merchant.id, key.mode, id);
  }

  @Post('subscriptions/:id/change')
  @HttpCode(200)
  @RequiresApiPermission('subscriptions:write')
  @ApiOperation({ summary: 'Change plan or quantity' })
  change(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ChangeSubscriptionDto) {
    return this.subs.change(key.merchant, key.mode, actor(key), id, { ...dto });
  }

  @Post('subscriptions/:id/cancel')
  @HttpCode(200)
  @RequiresApiPermission('subscriptions:write')
  @ApiOperation({ summary: 'End it now (default) or at the end of the paid period' })
  cancel(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelSubscriptionDto) {
    return this.subs.cancel(key.merchant, key.mode, actor(key), id, { ...dto });
  }

  @Post('subscriptions/:id/resume')
  @HttpCode(200)
  @RequiresApiPermission('subscriptions:write')
  @ApiOperation({ summary: 'Withdraw a cancellation scheduled for the end of the period' })
  resume(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.subs.resume(key.merchant, key.mode, actor(key), id);
  }
}
