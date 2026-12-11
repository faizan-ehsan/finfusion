import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { WalletService } from './wallet.service.js';
import { parseLimit, wholeList } from '../common/pagination.js';

export class WalletAssetDto {
  @IsString()
  @Length(2, 12)
  asset!: string;
}

@ApiTags('wallets')
@ApiBearerAuth()
@Controller('wallets')
export class WalletController {
  constructor(private readonly walletsSvc: WalletService) {}

  @Get()
  @ApiOperation({ summary: 'List wallets with available/held/pending balances' })
  async list(@CurrentUser() user: AuthUser) {
    // A user holds a bounded number of wallets, so this is returned whole —
    // but still in the standard `{ data, meta }` envelope so every list
    // response on the platform has the same shape.
    return wholeList(await this.walletsSvc.list(user.sub));
  }

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Open a wallet for an asset' })
  async open(@CurrentUser() user: AuthUser, @Body() dto: WalletAssetDto) {
    await this.walletsSvc.open(user.sub, dto.asset.toUpperCase());
    return { status: 'open' };
  }

  @Post(':asset/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Close a zero-balance wallet' })
  async close(@CurrentUser() user: AuthUser, @Param('asset') asset: string) {
    await this.walletsSvc.close(user.sub, asset.toUpperCase());
    return { status: 'closed' };
  }

  @Put('primary')
  @ApiOperation({ summary: 'Set the primary display currency' })
  async primary(@CurrentUser() user: AuthUser, @Body() dto: WalletAssetDto) {
    await this.walletsSvc.setPrimary(user.sub, dto.asset.toUpperCase());
    return { status: 'ok' };
  }

  @Get(':asset/history')
  @ApiOperation({ summary: 'Posting history for one asset wallet (cursor-paginated)' })
  async history(
    @CurrentUser() user: AuthUser,
    @Param('asset') asset: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.walletsSvc.history(user.sub, asset.toUpperCase(), parseLimit(limit), cursor);
  }
}
