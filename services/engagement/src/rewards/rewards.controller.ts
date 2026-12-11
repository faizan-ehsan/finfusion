import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, UnauthorizedException } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, type AuthUser } from '@finfusion/platform';
import { IdempotencyService } from '../common/idempotency.service.js';
import { uid } from '../common/query.js';
import { loadEngagementEnv } from '../config/env.js';
import { internalKeyMatches } from '../crypto/secrets.js';
import { AgentsService } from '../agents/agents.service.js';
import { RewardsService } from './rewards.service.js';
import { ProgramsService } from './programs.service.js';
import { CampaignsService } from './campaigns.service.js';
import { CampaignDto, PromoCodeDto, PromoRedeemDto, RedeemPointsDto, ReferralApplyDto } from './rewards.dto.js';

const IDEMPOTENCY = { name: 'Idempotency-Key', required: true, description: 'Doc 12 §2: required on every money-moving POST' };

/** The rewards hub (web #57, mobile #44): campaigns, cashback, points. */
@ApiTags('rewards')
@ApiBearerAuth()
@Controller('rewards')
export class RewardsController {
  constructor(
    private readonly rewards: RewardsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Active campaigns, what you earned, your points (web #57)' })
  hub(@CurrentUser() user: AuthUser | undefined) {
    return this.rewards.hub(uid(user));
  }

  @Get('grants')
  @ApiQuery({ name: 'kind', required: false, enum: ['cashback', 'referral_inviter', 'referral_invitee', 'promo', 'mission'] })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: 'Every reward paid to you, newest first' })
  grants(@CurrentUser() user: AuthUser | undefined, @Query('kind') kind?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.rewards.grantsOf(uid(user), { kind, limit, cursor });
  }

  @Get('series')
  @ApiQuery({ name: 'days', required: false, description: '7–90, default 30' })
  @ApiOperation({ summary: 'What you earned day by day — cashback, referrals, promo, missions, points (the rewards chart)' })
  series(@CurrentUser() user: AuthUser | undefined, @Query('days') days?: string) {
    return this.rewards.series(uid(user), { days });
  }

  @Get('points')
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: 'Your points earned and redeemed' })
  points(@CurrentUser() user: AuthUser | undefined, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.rewards.pointsHistory(uid(user), { limit, cursor });
  }

  @Post('redeem')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Redeem points into your wallet — 10 points = Rs 1, from 500 (S38)' })
  redeem(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: RedeemPointsDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'rewards.redeem' }, idem, dto, () => this.rewards.redeem(userId, dto.points), { required: true });
  }
}

/** Missions (web #58, mobile #45). */
@ApiTags('rewards')
@ApiBearerAuth()
@Controller('missions')
export class MissionsController {
  constructor(
    private readonly programs: ProgramsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Missions with your progress, what you can claim, and weekly streaks' })
  list(@CurrentUser() user: AuthUser | undefined) {
    return this.programs.missions(uid(user));
  }

  @Post(':code/claim')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: "Claim a finished mission's prize" })
  claim(@CurrentUser() user: AuthUser | undefined, @Param('code') code: string, @Headers('idempotency-key') idem: string | undefined) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'missions.claim' }, idem, { code }, () => this.programs.claim(userId, code), { required: true });
  }
}

/** Referrals (web #59, mobile #46). */
@ApiTags('rewards')
@ApiBearerAuth()
@Controller('referrals')
export class ReferralsController {
  constructor(private readonly programs: ProgramsService) {}

  @Get()
  @ApiOperation({ summary: 'Your code and link, the tiers, what you earned, who you invited' })
  overview(@CurrentUser() user: AuthUser | undefined) {
    return this.programs.overview(uid(user));
  }

  @Post('apply')
  @HttpCode(201)
  @ApiOperation({ summary: "Enter a friend's code — new customers, before their first payment" })
  apply(@CurrentUser() user: AuthUser | undefined, @Body() dto: ReferralApplyDto) {
    return this.programs.apply(uid(user), dto.code);
  }
}

/** Promo codes (web #60). */
@ApiTags('rewards')
@ApiBearerAuth()
@Controller('promo')
export class PromoController {
  constructor(
    private readonly programs: ProgramsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('redeem')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Redeem a promo code (verified customers; once per code; 3 in 30 days; 5 wrong tries an hour)' })
  redeem(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: PromoRedeemDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'promo.redeem' }, idem, dto, () => this.programs.redeemPromo(userId, dto.code), { required: true });
  }

  @Get('history')
  @ApiOperation({ summary: 'The promo codes you redeemed' })
  history(@CurrentUser() user: AuthUser | undefined) {
    return this.programs.promoHistory(uid(user));
  }
}

/** The campaign manager (admin #52). Reviewers only; approval needs a second person. */
@ApiTags('admin-rewards')
@ApiBearerAuth()
@Controller('admin/campaigns')
export class AdminCampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly agents: AgentsService,
  ) {}

  private async reviewer(user: AuthUser | undefined): Promise<string> {
    const id = uid(user);
    await this.agents.assertReviewer(id, null);
    return id;
  }

  @Get()
  @ApiQuery({ name: 'status', required: false, enum: ['draft', 'pending_approval', 'active', 'paused', 'ended'] })
  @ApiQuery({ name: 'kind', required: false, enum: ['cashback', 'referral', 'mission', 'promo'] })
  @ApiOperation({ summary: 'Every campaign, newest first' })
  async list(@CurrentUser() user: AuthUser | undefined, @Query('status') status?: string, @Query('kind') kind?: string) {
    await this.reviewer(user);
    return this.campaigns.list({ status, kind });
  }

  @Get(':id')
  @ApiOperation({ summary: 'One campaign: rules, budget, spend (reserved and in the ledger), recent grants' })
  async detail(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    await this.reviewer(user);
    return this.campaigns.detail(id);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Write a cashback or promo campaign, as a draft' })
  async create(@CurrentUser() user: AuthUser | undefined, @Body() dto: CampaignDto) {
    return this.campaigns.create(await this.reviewer(user), { ...dto });
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edit a draft' })
  async update(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CampaignDto) {
    return this.campaigns.update(await this.reviewer(user), id, { ...dto });
  }

  @Post(':id/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a draft for approval' })
  async submit(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.submit(await this.reviewer(user), id);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve — someone other than its author — and it goes live' })
  async approve(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.approve(await this.reviewer(user), id);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send it back to draft' })
  async reject(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.reject(await this.reviewer(user), id);
  }

  @Post(':id/pause')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pause: it pays nothing until resumed' })
  async pause(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.pause(await this.reviewer(user), id);
  }

  @Post(':id/resume')
  @HttpCode(200)
  @ApiOperation({ summary: 'Resume a paused campaign' })
  async resume(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.resume(await this.reviewer(user), id);
  }

  @Post(':id/end')
  @HttpCode(200)
  @ApiOperation({ summary: 'End it for good' })
  async end(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.end(await this.reviewer(user), id);
  }
}

/** Rewards & points ops (admin #54): the points liability, missions, promo codes. */
@ApiTags('admin-rewards')
@ApiBearerAuth()
@Controller('admin/rewards')
export class AdminRewardsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly agents: AgentsService,
  ) {}

  private async reviewer(user: AuthUser | undefined): Promise<string> {
    const id = uid(user);
    await this.agents.assertReviewer(id, null);
    return id;
  }

  @Get()
  @ApiOperation({ summary: "The points liability reconciled against the ledger; campaigns' spend; missions; promo codes" })
  async overview(@CurrentUser() user: AuthUser | undefined) {
    await this.reviewer(user);
    return this.campaigns.overview();
  }

  @Post('promo-codes')
  @HttpCode(201)
  @ApiOperation({ summary: 'A promo code under a promo campaign: reward, cap, expiry' })
  async createPromo(@CurrentUser() user: AuthUser | undefined, @Body() dto: PromoCodeDto) {
    return this.campaigns.createPromo(await this.reviewer(user), { ...dto });
  }

  @Post('promo-codes/:id/disable')
  @HttpCode(200)
  @ApiOperation({ summary: 'Stop a promo code' })
  async disable(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.setPromoStatus(await this.reviewer(user), id, 'disabled');
  }

  @Post('promo-codes/:id/enable')
  @HttpCode(200)
  @ApiOperation({ summary: 'Start a stopped promo code again' })
  async enable(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.setPromoStatus(await this.reviewer(user), id, 'active');
  }
}

/**
 * Where payments and merchant forward the events that earn rewards (their
 * outboxes' second destination). Internal: no gateway prefix reaches it.
 */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/rewards')
export class InternalRewardsController {
  private readonly env = loadEngagementEnv();

  constructor(private readonly rewards: RewardsService) {}

  @Post('events')
  @HttpCode(200)
  @ApiOperation({ summary: 'A forwarded event: bill.paid, topup.completed, pay.p2p.sent, merchant.payment.succeeded (internal)' })
  ingest(@Headers('x-internal-key') key: string | undefined, @Body() body: { topic?: string; event?: unknown }) {
    if (!internalKeyMatches(key, this.env.INTERNAL_API_KEY)) throw new UnauthorizedException('Invalid internal key');
    return this.rewards.ingest(body?.topic, body?.event);
  }
}
