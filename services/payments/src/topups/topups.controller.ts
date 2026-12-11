import { wholeList } from '../common/pagination.js';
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
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Throttle, type AuthUser } from '@finfusion/platform';
import { TopupsService } from './topups.service.js';
import { DonationsService } from '../donations/donations.service.js';
import { VouchersService } from '../vouchers/vouchers.service.js';
import {
 BundleQueryDto,
  BuyVoucherDto,
  CreateDonationDto,
  CreateTopupDto,
  RedeemVoucherDto,
  SaveNumberDto,
} from './topups.dto.js';

function requireKey(key?: string): string {
  // Mandatory rather than optional-with-a-fallback: generating one server-side
  // would make every network retry a fresh purchase, which is the exact failure
  // the header exists to prevent (api-standards §5).
  if (!key || key.length < 8) {
    throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
  }
  return key;
}

@ApiTags('topups')
@ApiBearerAuth()
@Controller('topups')
export class TopupsController {
  constructor(private readonly topups: TopupsService) {}

  @Get('operators')
  @ApiOperation({ summary: 'Mobile operators, local and international' })
  @ApiQuery({ name: 'country', required: false, example: 'PK' })
  operators(@Query('country') country?: string) {
    return wholeList(this.topups.listOperators(country));
  }

  @Get('bundles')
  @ApiOperation({ summary: 'Data, call and SMS bundles' })
  bundles(@Query() q: BundleQueryDto) {
    return wholeList(this.topups.listBundles(q.operatorId, q.kind));
  }

  /**
   * Which network a number is on.
   *
   * Throttled: it takes an arbitrary phone number and answers a question about
   * it. Unthrottled that is a bulk HLR-style lookup for anyone willing to
   * iterate, which is a privacy problem whether or not the data is simulated.
   */
  @Get('detect')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Detect the operator for a number' })
  @ApiQuery({ name: 'msisdn', example: '03001234567' })
  detect(@Query('msisdn') msisdn?: string) {
    if (!msisdn) throw new BadRequestException('msisdn query parameter is required');
    return this.topups.detect(msisdn);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Top up a phone, by amount or by bundle' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateTopupDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.topups.create(
      {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        idempotencyKey: requireKey(key),
      },
      dto,
    );
  }

  @Get('history')
  @ApiOperation({ summary: 'Top-ups this user has bought' })
  async history(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.topups.history(user.sub, limit ? Number(limit) : 20);
  }

  @Get('numbers')
  @ApiOperation({ summary: 'Saved numbers' })
  async numbers(@CurrentUser() user: AuthUser) {
    return wholeList(await this.topups.listNumbers(user.sub));
  }

  @Post('numbers')
  @HttpCode(201)
  @ApiOperation({ summary: 'Save a number for next time' })
  saveNumber(@CurrentUser() user: AuthUser, @Body() dto: SaveNumberDto) {
    return this.topups.saveNumber(user.sub, dto);
  }

  @Delete('numbers/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Forget a saved number' })
  forget(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.topups.forgetNumber(user.sub, id);
  }
}

@ApiTags('donations')
@ApiBearerAuth()
@Controller('donations')
export class DonationsController {
  constructor(private readonly donations: DonationsService) {}

  @Get('causes')
  @ApiOperation({ summary: 'Causes that can be donated to' })
  @ApiQuery({ name: 'category', required: false })
  causes(@Query('category') category?: string) {
    return wholeList(this.donations.listCauses(category));
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Donate to a cause (no platform fee)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  donate(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateDonationDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.donations.donate(
      {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        idempotencyKey: requireKey(key),
      },
      dto,
    );
  }

  @Get('history')
  @ApiOperation({ summary: 'Donations this user has made' })
  async history(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.donations.history(user.sub, limit ? Number(limit) : 20);
  }
}

@ApiTags('vouchers')
@ApiBearerAuth()
@Controller('vouchers')
export class VouchersController {
  constructor(private readonly vouchers: VouchersService) {}

  @Get('denominations')
  @ApiOperation({ summary: 'Face values a voucher can be bought at' })
  denominations() {
    return wholeList(this.vouchers.denominations());
  }

  /**
   * Buys a voucher. **The response contains the code, and nothing ever will
   * again** — only a hash of it is stored.
   */
  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Buy a voucher (the code is returned once)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  buy(
    @CurrentUser() user: AuthUser,
    @Body() dto: BuyVoucherDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.vouchers.buy(
      {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        idempotencyKey: requireKey(key),
      },
      dto,
    );
  }

  /**
   * Redeems a code into the caller's wallet.
   *
   * Throttled hard, and deliberately harder than the other write endpoints
   * here: this is the one place where guessing a string is worth money, so the
   * rate limit is part of the security model rather than capacity management.
   */
  @Post('redeem')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Redeem a voucher code' })
  redeem(@CurrentUser() user: AuthUser, @Body() dto: RedeemVoucherDto) {
    return this.vouchers.redeem({ userId: user.sub, tier: user.tier }, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Vouchers bought or redeemed by this user' })
  async mine(@CurrentUser() user: AuthUser) {
    return wholeList(await this.vouchers.mine(user.sub));
  }
}