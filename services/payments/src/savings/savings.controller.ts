import { wholeList } from '../common/pagination.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, type AuthUser } from '@finfusion/platform';
import { SavingsService } from './savings.service.js';
import {
 CreatePocketDto,
  CreateRuleDto,
  CreateTermDepositDto,
  PocketMoveDto,
  ProjectionQueryDto,
  SaveRuleDto,
  UpdatePocketDto,
} from './savings.dto.js';

@ApiTags('savings')
@ApiBearerAuth()
@Controller('savings')
export class SavingsController {
  constructor(private readonly savings: SavingsService) {}

  /**
   * What a term would pay, before committing to it (screen 56).
   *
   * Declared before `pockets/:id` and friends so the literal is never read as
   * an id — the ordering hazard P2 hit on `/payments`.
   */
  @Post('projection')
  @HttpCode(200)
  @ApiOperation({ summary: 'Project a term deposit’s profit without opening one' })
  project(@Body() dto: ProjectionQueryDto) {
    return this.savings.project(dto.principal, dto.termDays, dto.asset ?? 'USD');
  }

  @Get('pockets')
  @ApiOperation({ summary: 'Savings pockets, newest first' })
  @ApiQuery({ name: 'includeClosed', required: false })
  async list(@CurrentUser() user: AuthUser, @Query('includeClosed') includeClosed?: string) {
    return wholeList(await this.savings.listPockets(user.sub, includeClosed === 'true'));
  }

  @Post('pockets')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a savings pocket' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreatePocketDto) {
    return this.savings.createPocket(user.sub, dto);
  }

  @Post('deposits')
  @HttpCode(201)
  @ApiOperation({ summary: 'Open a term deposit' })
  createTerm(@CurrentUser() user: AuthUser, @Body() dto: CreateTermDepositDto) {
    return this.savings.createTermDeposit(user.sub, dto);
  }

  @Get('rules')
  @ApiOperation({ summary: 'Round-up and auto-save rules' })
  async rules(@CurrentUser() user: AuthUser) {
    return wholeList(await this.savings.listRules(user.sub));
  }

  /**
   * Set a rule, naming its pocket in the body.
   *
   * The flat form of `POST /savings/pockets/:id/rules`, and the one M04 §API
   * actually names. Both exist because they serve different callers — screen 55
   * has a pocket open in front of it and reaches for the nested route; a client
   * that already holds a pocket id has no reason to build a path from it — and
   * both delegate to the same `setRule`, so there is one place where a rule is
   * validated and one place where it is written.
   *
   * Declared above `pockets/:id` for the ordering reason `projection` is.
   */
  @Post('rules')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set the round-up or auto-save rule for a pocket' })
  async createRule(@CurrentUser() user: AuthUser, @Body() dto: CreateRuleDto) {
    const { pocketId, ...rule } = dto;
    return wholeList(await this.savings.setRule(user.sub, pocketId, rule));
  }

  @Delete('rules/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a rule' })
  async deleteRule(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.savings.deleteRule(user.sub, id);
  }

  @Get('pockets/:id')
  @ApiOperation({ summary: 'One pocket, with progress and term detail' })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.savings.getPocket(user.sub, id);
  }

  @Patch('pockets/:id')
  @ApiOperation({ summary: 'Rename a pocket, or change its goal' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePocketDto,
  ) {
    return this.savings.updatePocket(user.sub, id, dto);
  }

  @Post('pockets/:id/deposit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Move money in' })
  deposit(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PocketMoveDto,
  ) {
    return this.savings.deposit(user.sub, id, dto);
  }

  /**
   * Move money out.
   *
   * No step-up, and no idempotency key. Both are deliberate: this moves money
   * between two of the user's *own* sub-accounts, so there is no destination
   * for an attacker to choose and no amount for them to gain — the same
   * reasoning `RiskService` records for refusing to limit a refund. A duplicate
   * withdrawal returns the user's own money to the user's own wallet.
   */
  @Post('pockets/:id/withdraw')
  @HttpCode(200)
  @ApiOperation({ summary: 'Move money out. Breaking a term early forfeits nothing already paid.' })
  withdraw(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PocketMoveDto,
  ) {
    return this.savings.withdraw(user.sub, id, dto);
  }

  @Post('pockets/:id/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Empty a pocket and close it' })
  close(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.savings.closePocket(user.sub, id);
  }

  @Get('pockets/:id/movements')
  @ApiOperation({ summary: 'Deposits, round-ups, profit and withdrawals' })
  async movements(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit') limit?: string,
  ) {
    return this.savings.movements(user.sub, id, limit ? Number(limit) : 50);
  }

  @Post('pockets/:id/rules')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set the round-up or auto-save rule for a pocket' })
  async setRule(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveRuleDto,
  ) {
    return wholeList(await this.savings.setRule(user.sub, id, dto));
  }
}

/**
 * Drives the savings workers on demand.
 *
 * Same reason as every other internal controller here: a verification script
 * must not wait out a tick. Neither endpoint takes a `now`, and for accrual that
 * matters more than usual — a caller who could claim it was next year would pay
 * a year of simulated profit to every term deposit in the platform, each
 * correctly and exactly once. Exactly-once is not the same as safe.
 */
@ApiTags('internal')
@Controller('internal/savings')
export class SavingsInternalController {
  constructor(private readonly savings: SavingsService) {}

  /**
   * Credits any profit that is owed.
   *
   * The result is mapped rather than returned, and that is not tidiness:
   * `runAccrual` reports `credited` as a **bigint** — minor units, ADR-006 — and
   * `JSON.stringify` throws `TypeError: Do not know how to serialize a BigInt`.
   * So this route returned 500 every single time it succeeded, and 200 only
   * when there was nothing to do.
   *
   * Nothing in the test suite could see it. Every test calls the service
   * directly, and the worker never serialises its own return value. It took the
   * live walk, which is the argument for the live walk.
   *
   * `creditedMinor` rather than a decimal string, deliberately: one pass can
   * span assets with different scales, so there is no single scale to render it
   * at and a "total" in major units would be a number that means nothing.
   */
  @Public()
  @SkipThrottle()
  @Post('accrue')
  @HttpCode(200)
  @ApiOperation({ summary: 'Credit any profit that is owed (internal)' })
  async accrue(@Headers('x-internal-key') key?: string) {
    requireInternal(key);
    const result = await this.savings.runAccrual();
    return { pockets: result.pockets, creditedMinor: result.credited.toString() };
  }

  @Public()
  @SkipThrottle()
  @Post('auto-save')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run auto-save rules that are due (internal)' })
  autoSave(@Headers('x-internal-key') key?: string) {
    requireInternal(key);
    return this.savings.runAutoSave();
  }
}

function requireInternal(key?: string): void {
  const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
  if (key !== expected) throw new UnauthorizedException('Invalid internal key');
}