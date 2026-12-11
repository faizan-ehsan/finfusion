import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { MerchantAccess } from '../access/merchant-access.service.js';
import { uid } from '../merchants/merchants.controller.js';
import { parseMode } from '../acquiring/common.js';
import { SubscriptionsService } from './subscriptions.service.js';
import {
  CancelSubscriptionDto,
  ChangeSubscriptionDto,
  CreateSubscriptionDto,
  PlanDto,
  SubscriptionSettingsDto,
  TestAdvanceDto,
} from './subscriptions.dto.js';

const MODE = { name: 'mode', required: false, enum: ['test', 'live'], description: 'Defaults to test' };

/**
 * Subscriptions in the portal (screens #19–#22): plans (PlanBuilder), the
 * subscriber list, one subscription's history and changes, and dunning — the
 * failed payments being chased and the schedule that chases them.
 * `subscriptions:read` to look, `subscriptions:write` to change anything;
 * starting a new subscription needs the business not to be suspended.
 */
@ApiTags('merchant-subscriptions')
@ApiBearerAuth()
@Controller('merchants/:merchantId')
export class SubscriptionsController {
  constructor(
    private readonly access: MerchantAccess,
    private readonly subs: SubscriptionsService,
  ) {}

  // --- Plans -------------------------------------------------------------------------------

  @Get('plans')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Plans, newest first, each with how many subscriptions it is billing' })
  async plans(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('active') active?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.listPlans(merchantId, parseMode(mode), { active, limit, cursor });
  }

  @Post('plans')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Create a plan: a price, a billing period, a trial, a proration rule' })
  async createPlan(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Body() dto: PlanDto, @Query('mode') mode?: string) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'subscriptions:write');
    return this.subs.createPlan(merchant, parseMode(mode), { kind: 'user', id: userId }, { ...dto });
  }

  @Get('plans/:planId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One plan' })
  async plan(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.getPlan(merchantId, parseMode(mode), planId);
  }

  @Patch('plans/:planId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Rename, re-describe, change the trial or proration rule, archive or restore; the price only while nobody has subscribed' })
  async updatePlan(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: PlanDto,
    @Query('mode') mode?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'subscriptions:write');
    return this.subs.updatePlan(merchant, parseMode(mode), planId, { ...dto });
  }

  // --- Dunning settings -------------------------------------------------------------------------

  @Get('subscription-settings')
  @ApiOperation({ summary: 'The retry schedule for failed subscription payments' })
  async settings(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.getSettings(merchantId);
  }

  @Put('subscription-settings')
  @ApiOperation({ summary: 'Set the retry schedule: days after the first failure, 1–6 of them' })
  async updateSettings(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Body() dto: SubscriptionSettingsDto) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'subscriptions:write');
    return this.subs.updateSettings(merchant, { kind: 'user', id: userId }, { ...dto });
  }

  // --- Subscriptions -------------------------------------------------------------------------------

  @Get('subscriptions')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Subscriptions, newest first; filter by status, plan or customer, or search' })
  async list(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('status') status?: string,
    @Query('planId') planId?: string,
    @Query('customerId') customerId?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.list(merchantId, parseMode(mode), { status, planId, customerId, search, limit, cursor });
  }

  @Get('subscriptions-summary')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'MRR, counts by state, what is at risk in dunning, the last 30 days — per currency' })
  async summary(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Query('mode') mode?: string) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.summary(merchantId, parseMode(mode));
  }

  @Get('subscriptions-dunning')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Failed payments being retried, the schedule, and what was recovered or lost in 30 days' })
  async dunning(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Query('mode') mode?: string) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.dunning(merchantId, parseMode(mode));
  }

  @Post('subscriptions')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Subscribe a customer to a plan — at once with a saved method, or by a link they open' })
  async create(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Body() dto: CreateSubscriptionDto, @Query('mode') mode?: string) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'subscriptions:write');
    return this.subs.create(merchant, parseMode(mode), { kind: 'user', id: userId }, { ...dto });
  }

  @Get('subscriptions/:subscriptionId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One subscription: its bills, payments, method and timeline' })
  async get(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'subscriptions:read');
    return this.subs.get(merchantId, parseMode(mode), subscriptionId);
  }

  @Post('subscriptions/:subscriptionId/change')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Change plan or quantity — prorated now, or at the next renewal' })
  async change(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Body() dto: ChangeSubscriptionDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'subscriptions:write');
    return this.subs.change(merchant, parseMode(mode), { kind: 'user', id: userId }, subscriptionId, { ...dto });
  }

  @Delete('subscriptions/:subscriptionId/pending-change')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Drop a change scheduled for the next renewal' })
  async cancelPendingChange(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'subscriptions:write');
    return this.subs.cancelPendingChange(merchant, parseMode(mode), { kind: 'user', id: userId }, subscriptionId);
  }

  @Post('subscriptions/:subscriptionId/cancel')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'End it now, or at the end of the paid period' })
  async cancel(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Body() dto: CancelSubscriptionDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'subscriptions:write');
    return this.subs.cancel(merchant, parseMode(mode), { kind: 'user', id: userId }, subscriptionId, { ...dto });
  }

  @Post('subscriptions/:subscriptionId/resume')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Withdraw a cancellation scheduled for the end of the period' })
  async resume(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'subscriptions:write');
    return this.subs.resume(merchant, parseMode(mode), { kind: 'user', id: userId }, subscriptionId);
  }

  @Post('subscriptions/:subscriptionId/retry')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Retry an overdue payment now (counts as one of the scheduled attempts)' })
  async retry(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Query('mode') mode?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'subscriptions:write');
    return this.subs.retry(merchant, parseMode(mode), subscriptionId);
  }

  @Post('subscriptions/:subscriptionId/test-advance')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Test mode: run the next billing moment now, with a chosen outcome' })
  async testAdvance(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('subscriptionId', ParseUUIDPipe) subscriptionId: string,
    @Body() dto: TestAdvanceDto,
    @Query('mode') mode?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'subscriptions:write');
    return this.subs.testAdvance(merchant, parseMode(mode), subscriptionId, { ...dto });
  }
}
