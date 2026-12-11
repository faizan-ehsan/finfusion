import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Throttle, type AuthUser } from '@finfusion/platform';
import { BillsService } from './bills.service.js';
import { BillHistoryQueryDto, FetchBillDto, SaveBillerDto } from './bills.dto.js';
import { wholeList } from '../common/pagination.js';

@ApiTags('bills')
@ApiBearerAuth()
@Controller()
export class BillsController {
  constructor(private readonly bills: BillsService) {}

  @Get('billers')
  @ApiOperation({ summary: 'Biller directory, optionally filtered by category' })
  @ApiQuery({ name: 'category', required: false, example: 'electricity' })
  listBillers(@Query('category') category?: string) {
    return wholeList(this.bills.listBillers(category));
  }

  /**
   * Look up a bill.
   *
   * Throttled: this takes an arbitrary consumer number and returns the account
   * holder's name. Unthrottled, that is a name-lookup oracle for anyone willing
   * to iterate reference numbers, which is a privacy problem regardless of
   * whether the bills behind it are simulated.
   */
  @Post('bills/fetch')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Fetch a bill by biller and consumer number' })
  fetch(@CurrentUser() user: AuthUser, @Body() dto: FetchBillDto) {
    return this.bills.fetch(user.sub, dto);
  }

  /**
   * Pay a fetched bill.
   *
   * No `Idempotency-Key` header, deliberately — the same reasoning as refunds.
   * The ledger key is derived from the bill id, so a client cannot generate a
   * fresh key and pay the same bill twice; a double-tap replays the first
   * payment. A header here would hand the client a way to defeat that.
   */
  @Post('bills/:id/pay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pay a fetched bill (idempotent by bill id)' })
  pay(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bills.pay(
      { userId: user.sub, tier: user.tier, hasStepUp: user.stepUp === true },
      id,
    );
  }

  @Get('bills/history')
  @ApiOperation({ summary: 'Bills this user has fetched or paid' })
  history(@CurrentUser() user: AuthUser, @Query() query: BillHistoryQueryDto) {
    return this.bills.history(user.sub, query);
  }

  @Get('bills/saved')
  @ApiOperation({ summary: 'Saved billers, so a reference need not be retyped' })
  async listSaved(@CurrentUser() user: AuthUser) {
    return wholeList(await this.bills.listSaved(user.sub));
  }

  @Post('bills/saved')
  @HttpCode(201)
  @ApiOperation({ summary: 'Save a biller and reference' })
  save(@CurrentUser() user: AuthUser, @Body() dto: SaveBillerDto) {
    return this.bills.save(user.sub, dto);
  }

  @Delete('bills/saved/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Forget a saved biller' })
  removeSaved(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bills.removeSaved(user.sub, id);
  }
}
