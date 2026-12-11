import {
  BadRequestException,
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
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, type AuthUser } from '@finfusion/platform';
import { wholeList } from '../common/pagination.js';
import { InsightsService } from './insights.service.js';
import { BudgetDto, CashflowQueryDto, RecategorizeDto, SpendQueryDto } from './insights.dto.js';

/**
 * Budgeting analytics — screen 17 and mobile screen 15.
 *
 * M04 §API names `GET /insights/spend` and `GET /insights/cashflow`. The screen
 * specs name three more things: "recategorize transactions", "set budgets" and a
 * merchant breakdown. Those are built here rather than deferred, because a
 * screen naming a control with no service behind it is a gap that surfaces
 * during P4.10's UI work with nothing to call — the same shape as the missing
 * `POST /savings/rules` that P4.8's audit found.
 *
 * Budgets live under `/insights` rather than at `/budgets` so the whole screen
 * is one gateway prefix. One route table entry, one place to change.
 */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('insights')
export class InsightsController {
  constructor(private readonly insights: InsightsService) {}

  /**
   * The category list, for a picker.
   *
   * Declared before every `:id` route for the ordering reason P2 learned on
   * `/payments`: a literal path segment must be matched before a parameter can
   * swallow it.
   */
  /*
   * `wholeList`, not `{ data }`.
   *
   * Doc 12 §4: "List responses always `{ data: [], meta: {} }`." A client
   * cannot otherwise tell "twenty items, that is all" from "twenty items,
   * there are more" — and a category picker that silently showed the first
   * twenty of twenty-one would be wrong in a way nobody could see.
   *
   * `wholeList` is honest here because this genuinely is the whole collection:
   * it reports `hasMore: false` because there is no more, not because nobody
   * checked.
   */
  @Get('categories')
  @ApiOperation({ summary: 'Every spend category, ordered as the UI should show them' })
  async categories() {
    return wholeList(await this.insights.listCategories());
  }

  /**
   * Spend by category and by counterparty (screen 17's donut and merchant list).
   *
   * Defaults to the current month, because that is what the screen opens on and
   * a client should not have to compute a date range to render its first view.
   */
  @Get('spend')
  @ApiOperation({ summary: 'Spend by category and counterparty over a window' })
  async spend(@CurrentUser() user: AuthUser, @Query() q: SpendQueryDto) {
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from
      ? new Date(q.from)
      : new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
    return this.insights.spend(user.sub, from, to);
  }

  @Get('cashflow')
  @ApiOperation({ summary: 'Money in, out and spent per month' })
  async cashflow(@CurrentUser() user: AuthUser, @Query() q: CashflowQueryDto) {
    return this.insights.cashflow(user.sub, q.months ?? 6);
  }

  @Get('transactions')
  @ApiOperation({ summary: 'Categorised movements, newest first' })
  @ApiQuery({ name: 'review', required: false, description: 'Only what the rules were unsure of' })
  @ApiQuery({ name: 'limit', required: false })
  async transactions(
    @CurrentUser() user: AuthUser,
    @Query('review') review?: string,
    @Query('limit') limit?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    // Already a `Page` — this one takes a limit, so `hasMore` is computed
    // rather than assumed. `wholeList` here would claim the list is complete
    // when it may have been truncated, which is a lie a client acts on.
    return this.insights.transactions(user.sub, {
      // Strict `'true'`, not any truthy string: `?review=false` reaching the
      // service as `true` would show a review queue to somebody who asked for
      // the full list. The same coercion trap `includeClosed` carries.
      review: review === 'true',
      limit: limit ? Number(limit) : undefined,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    });
  }

  /**
   * A user's correction, which wins permanently.
   *
   * `:kind` and `:id` together, because the activity feed reuses source-table
   * ids across kinds — a voucher appears as both `purchase` and `redeem`
   * carrying one id. Keyed on the id alone, correcting one would silently
   * correct the other.
   *
   * `:id` is a `ParseUUIDPipe` and `:kind` deliberately is not: kind is a short
   * enum-ish string the service validates against what it holds, and a pipe
   * here would only move the same 404 earlier.
   */
  @Patch('transactions/:kind/:id')
  @ApiOperation({ summary: 'Recategorise one movement' })
  async recategorize(
    @CurrentUser() user: AuthUser,
    @Param('kind') kind: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecategorizeDto,
  ) {
    return this.insights.recategorize(user.sub, kind, id, dto);
  }

  @Get('budgets')
  @ApiOperation({ summary: 'Budgets with this month’s spend against them' })
  async budgets(@CurrentUser() user: AuthUser) {
    return wholeList(await this.insights.listBudgets(user.sub));
  }

  /**
   * `PUT`, not `POST`: one budget per category is the rule the unique index
   * enforces, so setting one is idempotent by nature. A `POST` would imply a
   * second budget is creatable and then fail on a constraint.
   */
  @Put('budgets')
  @HttpCode(200)
  @ApiOperation({ summary: 'Set the monthly budget for a category' })
  async setBudget(@CurrentUser() user: AuthUser, @Body() dto: BudgetDto) {
    return this.insights.setBudget(user.sub, dto);
  }

  @Delete('budgets/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a budget' })
  async deleteBudget(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.insights.deleteBudget(user.sub, id);
  }
}

/**
 * Backfills categories for movements that predate the feature.
 *
 * Internal, because it is a migration-time job rather than something a user
 * does: the relay categorises movements as they settle, so only history needs
 * filling, and only once. It is also how a verification script gets a populated
 * donut without waiting for a month of traffic.
 *
 * It takes a `userId` rather than acting on the caller, which is exactly why it
 * must not be reachable from the gateway — and it is not: `/api/v1/insights`
 * routes to this service, but the gateway's table has no `/internal` prefix at
 * all, so this path is unreachable from the public edge whatever key is
 * presented.
 */
@ApiTags('internal')
@Controller('internal/insights')
export class InsightsInternalController {
  constructor(private readonly insights: InsightsService) {}

  @Public()
  @SkipThrottle()
  @Post('backfill')
  @HttpCode(200)
  @ApiOperation({ summary: 'Categorise a user’s existing movements (internal)' })
  async backfill(
    @Body() body: { userId?: string; limit?: number },
    @Headers('x-internal-key') key?: string,
  ) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    // 400, not 401: the caller authenticated fine and asked for something
    // incoherent. Returning 401 here would send an operator looking for a key
    // problem that does not exist.
    if (!body?.userId) throw new BadRequestException('userId is required');
    return this.insights.backfill(body.userId, body.limit);
  }
}
