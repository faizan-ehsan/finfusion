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
  Patch,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, Throttle, type AuthUser } from '@finfusion/platform';
import { RemittanceService } from './remittance.service.js';
import {
 CreateRemittanceDto,
  QuoteRemittanceDto,
  ReleaseHoldDto,
  SaveRecipientDto,
  UpdateRecipientDto,
} from './remittance.dto.js';

function requireKey(key?: string): string {
  if (!key || key.length < 8) {
    throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
  }
  return key;
}

@ApiTags('remittance')
@ApiBearerAuth()
@Controller('remit')
export class RemittanceController {
  constructor(private readonly remit: RemittanceService) {}

  @Get('corridors')
  @ApiOperation({ summary: 'Corridors available to send on' })
  @ApiQuery({ name: 'sendAsset', required: false, example: 'GBP' })
  @ApiQuery({ name: 'receiveCountry', required: false, example: 'PK' })
  corridors(@Query('sendAsset') sendAsset?: string, @Query('receiveCountry') country?: string) {
    return wholeList(this.remit.listCorridors(sendAsset, country));
  }

  /**
   * Prices a transfer across every delivery method.
   *
   * Throttled, and not only for load. A quote endpoint is a rate feed with a
   * login: unthrottled, it is a way to poll our pricing continuously and trade
   * against the spread. Thirty a minute is far more than anybody filling in a
   * form needs and far less than that is worth.
   */
  @Post('quote')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Price a transfer — fee, rate and delivery time per method' })
  quote(@CurrentUser() user: AuthUser, @Body() dto: QuoteRemittanceDto) {
    return this.remit.quote(user.sub, dto);
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Fund a quoted transfer' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateRemittanceDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.remit.create(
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
  @ApiOperation({ summary: 'Transfers this user has sent' })
  async history(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.remit.list(user.sub, limit ? Number(limit) : 20);
  }

  // --- Saved payees (screen 45) ---------------------------------------------
  //
  // All four are declared before `:id` below, so "recipients" is never read as
  // a transfer id.

  @Get('recipients')
  @ApiOperation({ summary: 'Payees abroad, most recently used first' })
  @ApiQuery({ name: 'corridorId', required: false, example: 'GB-PK' })
  async recipients(@CurrentUser() user: AuthUser, @Query('corridorId') corridorId?: string) {
    return wholeList(await this.remit.listRecipients(user.sub, corridorId));
  }

  @Post('recipients')
  @HttpCode(201)
  @ApiOperation({ summary: 'Save a payee abroad' })
  saveRecipient(@CurrentUser() user: AuthUser, @Body() dto: SaveRecipientDto) {
    return this.remit.saveRecipient(user.sub, dto);
  }

  /**
   * Renames a payee, or corrects a name or bank.
   *
   * There is deliberately no way to edit the destination itself. Changing an
   * IBAN in place would silently redirect every future transfer to a payee the
   * sender still recognises by nickname — an account takeover wearing the
   * costume of a typo fix. Correcting one means saving the new destination and
   * forgetting the old.
   */
  @Patch('recipients/:id')
  @ApiOperation({ summary: 'Rename a payee, or fix a name or bank (never the destination)' })
  updateRecipient(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRecipientDto,
  ) {
    return this.remit.updateRecipient(user.sub, id, dto);
  }

  @Delete('recipients/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Forget a payee. Transfers already sent to them stay.' })
  forgetRecipient(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.remit.forgetRecipient(user.sub, id);
  }

  /**
   * One transfer, with its tracking timeline (screen 44).
   *
   * Declared after `corridors` and `history` so those literals are not
   * swallowed by this parameter — the ordering hazard P2 hit on `/payments`.
   * `ParseUUIDPipe` would reject them anyway, but relying on a 400 to
   * disambiguate a route is a trap for whoever adds the next literal path.
   */
  @Get(':id')
  @ApiOperation({ summary: 'A transfer and its tracking timeline' })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.remit.get(user.sub, id);
  }
}

/**
 * Compliance decisions and the corridor machine.
 *
 * Separate controller because these are not the sender's to call: a hold the
 * sender could release themselves would not be a compliance control, and a
 * delivery the sender could trigger would not be a corridor.
 */
@ApiTags('internal')
@Controller('internal/remit')
export class RemittanceInternalController {
  constructor(private readonly remit: RemittanceService) {}

  /**
   * Drives the corridor on demand.
   *
   * The same reason the rail, scheduler, auto-pay and voucher internals exist:
   * a verification script must not have to wait out a tick to see a transfer
   * move. `now` is not a parameter, for the reason it is not one there — a
   * caller who could claim it was next year would exhaust every retry budget in
   * the system and refund every in-flight transfer at once.
   */
  @Public()
  @SkipThrottle()
  @Post('advance')
  @HttpCode(200)
  @ApiOperation({ summary: 'Advance every transfer that is due (internal)' })
  advance(@Headers('x-internal-key') key?: string) {
    requireInternal(key);
    return this.remit.advanceDue();
  }

  @Public()
  @SkipThrottle()
  @Post(':id/decision')
  @HttpCode(200)
  @ApiOperation({ summary: 'Release or reject a transfer held for compliance (internal)' })
  decide(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReleaseHoldDto,
    @Headers('x-internal-key') key?: string,
  ) {
    requireInternal(key);
    return this.remit.decideHold(id, dto);
  }
}

function requireInternal(key?: string): void {
  const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
  if (key !== expected) throw new UnauthorizedException('Invalid internal key');
}