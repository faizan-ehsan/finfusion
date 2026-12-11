import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsString, IsUUID, Length, Matches } from 'class-validator';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { FxService } from './fx.service.js';
import { wholeList } from '../common/pagination.js';

export class QuoteDto {
  @IsString() @Length(2, 12) fromAsset!: string;
  @IsString() @Length(2, 12) toAsset!: string;
  @Matches(/^\d+(\.\d+)?$/, { message: 'amount must be a positive decimal string' })
  amount!: string;
}

export class ConvertDto {
  @IsUUID() quoteId!: string;
}

export class AlertDto {
  @IsString() @Length(2, 12) fromAsset!: string;
  @IsString() @Length(2, 12) toAsset!: string;
  @IsIn(['above', 'below']) direction!: 'above' | 'below';
  @Matches(/^\d+(\.\d+)?$/) thresholdRate!: string;
}

export class RuleDto extends AlertDto {
  @Matches(/^\d+(\.\d+)?$/) amount!: string;
}

export class RulePatchDto {
  @IsBoolean() enabled!: boolean;
}

@ApiTags('fx')
@ApiBearerAuth()
@Controller('fx')
export class FxController {
  constructor(private readonly fx: FxService) {}

  @Get('rates')
  @ApiOperation({ summary: 'Live mid-market rates, e.g. ?pairs=USD-PKR,BTC-USDT' })
  async rates(@Query('pairs') pairs?: string) {
    const list = (pairs ?? 'USD-PKR,EUR-USD,BTC-USDT,ETH-USDT')
      .split(',')
      .map((p) => p.trim().split('-'))
      .filter((p) => p.length === 2)
      .map(([from, to]) => ({ from: from.toUpperCase(), to: to.toUpperCase() }));
    return wholeList(await this.fx.rates(list));
  }

  @Get('rate-board')
  @ApiOperation({ summary: 'Live rate board vs a base currency, with spread + sparkline' })
  async rateBoard(@Query('base') base?: string) {
    const b = (base || 'USD').toUpperCase();
    return { base: b, ...wholeList(await this.fx.rateBoard(b)) };
  }

  @Post('quote')
  @HttpCode(201)
  @ApiOperation({ summary: 'Issue a rate-locked quote (30s TTL) with fee breakdown' })
  quote(@CurrentUser() user: AuthUser, @Body() dto: QuoteDto) {
    return this.fx.quote(user.sub, dto.fromAsset.toUpperCase(), dto.toAsset.toUpperCase(), dto.amount);
  }

  @Post('convert')
  @HttpCode(200)
  @ApiOperation({ summary: 'Execute a conversion for an unexpired quote (idempotent)' })
  convert(
    @CurrentUser() user: AuthUser,
    @Body() dto: ConvertDto,
    @Headers('idempotency-key') idem?: string,
  ) {
    if (!idem || idem.length < 8) {
      throw new BadRequestException('Idempotency-Key header (min 8 chars) is required');
    }
    return this.fx.convert(user.sub, dto.quoteId, idem);
  }

  // --- Alerts --------------------------------------------------------------

  @Get('alerts')
  @ApiOperation({ summary: 'List my rate alerts' })
  async alerts(@CurrentUser() user: AuthUser) {
    return wholeList(await this.fx.listAlerts(user.sub));
  }

  @Post('alerts')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a rate alert' })
  createAlert(@CurrentUser() user: AuthUser, @Body() dto: AlertDto) {
    return this.fx.createAlert(
      user.sub,
      dto.fromAsset.toUpperCase(),
      dto.toAsset.toUpperCase(),
      dto.direction,
      dto.thresholdRate,
    );
  }

  @Delete('alerts/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a rate alert' })
  async deleteAlert(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.fx.deleteAlert(user.sub, id);
  }

  // --- Auto-convert rules --------------------------------------------------

  @Get('auto-rules')
  @ApiOperation({ summary: 'List my auto-convert rules' })
  async rules(@CurrentUser() user: AuthUser) {
    return wholeList(await this.fx.listRules(user.sub));
  }

  @Post('auto-rules')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create an auto-convert rule' })
  createRule(@CurrentUser() user: AuthUser, @Body() dto: RuleDto) {
    return this.fx.createRule(
      user.sub,
      dto.fromAsset.toUpperCase(),
      dto.toAsset.toUpperCase(),
      dto.direction,
      dto.thresholdRate,
      dto.amount,
    );
  }

  @Patch('auto-rules/:id')
  @ApiOperation({ summary: 'Enable/disable an auto-convert rule' })
  patchRule(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: RulePatchDto) {
    return this.fx.setRuleEnabled(user.sub, id, dto.enabled);
  }

  @Delete('auto-rules/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete an auto-convert rule' })
  async deleteRule(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.fx.deleteRule(user.sub, id);
  }
}
