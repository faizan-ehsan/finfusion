import {
  BadRequestException,
  Body,
  Controller,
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
import { TransfersService } from './transfers.service.js';
import { InitiateTransferDto, TitleFetchDto } from './transfers.dto.js';
import { parseLimit } from '../common/pagination.js';

@ApiTags('transfers')
@ApiBearerAuth()
@Controller('transfers')
export class TransfersController {
  constructor(private readonly transfers: TransfersService) {}

  @Get('bank/my-iban')
  @ApiOperation({ summary: 'My virtual IBAN, issued on first ask' })
  myIban(@CurrentUser() user: AuthUser) {
    return this.transfers.myIban(user.sub);
  }

  /**
   * Throttled: it maps an account number to a person's name, so an unthrottled
   * version is an account-holder enumeration tool. Twenty a minute is more than
   * anyone typing an IBAN by hand will ever need.
   */
  @Post('bank/title-fetch')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Resolve an IBAN to its account holder before sending' })
  titleFetch(@Body() dto: TitleFetchDto) {
    return this.transfers.titleFetch(dto.iban);
  }

  @Get('bank/quote')
  @ApiOperation({ summary: 'Both rails priced for an amount, with fee and ETA' })
  @ApiQuery({ name: 'asset', example: 'USD' })
  @ApiQuery({ name: 'amount', example: '500.00' })
  quote(@Query('asset') asset?: string, @Query('amount') amount?: string) {
    if (!asset || !amount) throw new BadRequestException('asset and amount are required');
    return this.transfers.quote(asset, amount);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel a transfer the bank has not accepted yet' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.cancel(user.sub, id);
  }

  @Post('bank')
  @HttpCode(201)
  @ApiOperation({ summary: 'Send money to a bank account (idempotent)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  initiate(
    @CurrentUser() user: AuthUser,
    @Body() dto: InitiateTransferDto,
    @Headers('idempotency-key') key?: string,
  ) {
    if (!key || key.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }
    return this.transfers.initiate(
      { userId: user.sub, tier: user.tier, hasStepUp: user.stepUp === true, idempotencyKey: key },
      dto,
    );
  }

  @Get()
  @ApiOperation({ summary: 'My bank transfers, newest first' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  list(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.transfers.list(user.sub, parseLimit(limit), cursor);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One transfer with its full status timeline' })
  one(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.transfers.view(user.sub, id);
  }
}
