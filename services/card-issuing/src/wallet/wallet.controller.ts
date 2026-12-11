import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequiresStepUp, type AuthUser } from '@finfusion/platform';
import { ProvisionWalletDto, WalletTapDto } from '../cards/cards.dto.js';
import { AuthorizationsService } from '../authorizations/authorizations.service.js';
import { IdempotencyService } from '../network/idempotency.service.js';
import { SimulatorEnabledGuard } from '../network/simulator.guard.js';
import { WalletTokensService } from './wallet-tokens.service.js';

/**
 * Apple Pay / Google Pay for a card — P05 §Outputs' "tokenization mocked at the
 * adapter" (P5.11).
 *
 * Nested under the card because a token has no meaning apart from one, and so
 * that the card's ownership check is the first thing every route does.
 */
@ApiTags('cards')
@ApiBearerAuth()
@Controller('cards/:id/wallet-tokens')
export class WalletController {
  constructor(
    private readonly wallet: WalletTokensService,
    private readonly auth: AuthorizationsService,
    private readonly idem: IdempotencyService,
  ) {}

  private uid(user: AuthUser | undefined): string {
    if (!user?.sub) throw new UnauthorizedException();
    return user.sub;
  }

  @Get()
  @ApiOperation({ summary: 'The wallets this card has been added to' })
  async list(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    const data = await this.wallet.list(id, this.uid(user));
    return { data, meta: { count: data.length, hasMore: false, nextCursor: null } };
  }

  /**
   * Step-up gated, like revealing the number: see the note on
   * `WalletTokensService` for why adding a card to a phone is the move that
   * turns a stolen session into money.
   */
  @Post()
  @RequiresStepUp()
  @ApiOperation({ summary: 'Add the card to Apple Pay or Google Pay (step-up required)' })
  provision(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ProvisionWalletDto,
  ) {
    return this.wallet.provision(id, this.uid(user), dto);
  }

  @Delete(':tokenId')
  @HttpCode(200)
  @ApiOperation({ summary: 'Remove the card from one phone. The card itself is untouched.' })
  remove(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('tokenId', ParseUUIDPipe) tokenId: string,
  ) {
    return this.wallet.remove(id, this.uid(user), tokenId);
  }

  /**
   * Pay with the phone — sandbox only, and behind the simulator flag.
   *
   * The authorization runs through exactly the path a card-network request
   * does, presented with the wallet token instead of the card's token. That is
   * the point of the route: it proves the token is a real credential that the
   * card's controls, limits, freeze and balance all apply to.
   */
  @Post(':tokenId/tap')
  @HttpCode(200)
  @UseGuards(SimulatorEnabledGuard)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Required. A retry with the same key returns the original answer.',
  })
  @ApiOperation({ summary: 'Simulate paying with the phone at a terminal (sandbox)' })
  async tap(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('tokenId', ParseUUIDPipe) tokenId: string,
    @Body() dto: WalletTapDto,
    @Headers('idempotency-key') key?: string,
  ) {
    const caller = this.uid(user);
    const { tokenRef, asset } = await this.wallet.refFor(id, caller, tokenId);
    // Remembered under `authorize` because that is what a tap is — one key
    // space for every way of asking for an authorization, so a key reused
    // across the two routes is caught as the conflict it is.
    return this.idem.run(caller, 'authorize', key, { tokenId, ...dto }, () =>
      this.auth.authorize(
        { token: tokenRef, merchantId: dto.merchantId, amount: dto.amount, asset, channel: 'contactless' },
        caller,
      ),
    );
  }
}
