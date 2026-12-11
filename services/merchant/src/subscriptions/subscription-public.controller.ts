import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Throttle, type AuthUser } from '@finfusion/platform';
import { limitedList } from '@finfusion/dto';
import { uid } from '../merchants/merchants.controller.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { CancelMineDto, SubscriptionMethodDto } from './subscriptions.dto.js';

/**
 * The customer's side of a subscription (`/api/v1/checkout/…`).
 *
 * **The hosted page** (`subscriptions/:token`) — public, like an invoice: the
 * link is the credential (24 random base62 characters). It shows the offer
 * and its terms; starting a free trial needs the customer's own sign-in and a
 * step-up, and paying opens an ordinary checkout, which needs sign-in too.
 *
 * **Their subscriptions** (`my-subscriptions`) — signed in: every live
 * subscription the user pays, at any business, to see, cancel, resume, or give
 * a new payment method. Someone else's reads as not found.
 */
@ApiTags('checkout')
@Controller('checkout')
export class SubscriptionPublicController {
  constructor(private readonly subs: SubscriptionsService) {}

  @Public()
  @Get('subscriptions/:token')
  @ApiOperation({ summary: 'A subscription offer as its customer sees it: the plan, the terms, where it stands' })
  view(@Param('token') token: string) {
    return this.subs.publicView(token);
  }

  @Public()
  @Post('subscriptions/:token/checkout')
  @HttpCode(201)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Open a checkout for the first period, or for what a past-due subscription owes' })
  checkout(@Param('token') token: string) {
    return this.subs.openCheckout(token);
  }

  @ApiBearerAuth()
  @Post('subscriptions/:token/start-trial')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Start the free trial: keep a method on file (signed in, stepped up); nothing is charged today' })
  startTrial(@CurrentUser() user: AuthUser | undefined, @Param('token') token: string, @Body() dto: SubscriptionMethodDto) {
    return this.subs.startTrialFromPage(token, { payer: { userId: uid(user), stepUp: user?.stepUp === true } }, { method: dto.method, cardId: dto.cardId });
  }

  /** A test-mode trial starts with a chosen outcome and no FinFusion account, like a test checkout. */
  @Public()
  @Post('subscriptions/:token/test-start-trial')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Test mode: start the free trial with a chosen outcome — no sign-in' })
  testStartTrial(@Param('token') token: string, @Body() dto: SubscriptionMethodDto) {
    return this.subs.startTrialFromPage(token, { test: true, outcome: dto.outcome }, { method: dto.method, cardId: dto.cardId });
  }

  @ApiBearerAuth()
  @Get('my-subscriptions')
  @ApiOperation({ summary: 'Your subscriptions, at every business' })
  async mine(@CurrentUser() user: AuthUser | undefined) {
    return limitedList(await this.subs.mine(uid(user)), 200);
  }

  @ApiBearerAuth()
  @Get('my-subscriptions/:id')
  @ApiOperation({ summary: 'One of your subscriptions, with its charges' })
  mineOne(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.subs.mineOne(uid(user), id);
  }

  @ApiBearerAuth()
  @Post('my-subscriptions/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel — it runs to the end of what you paid for (a trial ends without a charge)' })
  cancel(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelMineDto) {
    return this.subs.cancelMine(uid(user), id, dto.reason);
  }

  @ApiBearerAuth()
  @Post('my-subscriptions/:id/resume')
  @HttpCode(200)
  @ApiOperation({ summary: 'Keep it after all — undo a cancellation before the period ends' })
  resume(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.subs.resumeMine(uid(user), id);
  }

  @ApiBearerAuth()
  @Post('my-subscriptions/:id/payment-method')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pay it with another method (needs a step-up); an overdue payment is retried on it at once' })
  updateMethod(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubscriptionMethodDto) {
    return this.subs.updateMethodMine({ userId: uid(user), stepUp: user?.stepUp === true }, id, { method: dto.method, cardId: dto.cardId });
  }
}
