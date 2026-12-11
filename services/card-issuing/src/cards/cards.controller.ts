import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Audited, CurrentUser, RequiresStepUp, type AuthUser } from '@finfusion/platform';
import { CardsService } from './cards.service.js';
import {
  ControlsDto,
  CreateCardDto,
  OrderPhysicalDto,
  RevealDto,
  SetLimitsDto,
  SetPinDto,
} from './cards.dto.js';

@ApiTags('cards')
@ApiBearerAuth()
@Controller('cards')
export class CardsController {
  constructor(private readonly cards: CardsService) {}

  private uid(user: AuthUser | undefined): string {
    if (!user?.sub) throw new UnauthorizedException();
    return user.sub;
  }

  @Post()
  @ApiOperation({ summary: 'Issue a card. Returns the PAN and CVV once, and never again without step-up.' })
  create(@CurrentUser() user: AuthUser | undefined, @Body() dto: CreateCardDto) {
    return this.cards.create(this.uid(user), dto);
  }

  @Get()
  @ApiOperation({ summary: 'Every card the caller owns' })
  async list(@CurrentUser() user: AuthUser | undefined) {
    const data = await this.cards.list(this.uid(user));
    // The uniform list envelope doc 12 requires, and `verify-api-standards`
    // checks on every reachable list route.
    return { data, meta: { count: data.length, hasMore: false, nextCursor: null } };
  }

  /**
   * Declared before `:id` so the literal is never parsed as an id.
   *
   * The ordering hazard P2 hit on `/payments` and P4 hit again on `/savings`.
   * A `ParseUUIDPipe` would turn the collision into a 400 rather than a wrong
   * answer, which is better but still wrong.
   */
  @Get('merchants')
  @ApiOperation({ summary: 'Simulated merchants a card can be locked to or bought from' })
  async merchants() {
    const data = await this.cards.simulatedMerchants();
    return { data, meta: { count: data.length, hasMore: false, nextCursor: null } };
  }

  @Get(':id')
  @ApiOperation({ summary: 'One card with its controls, limits, usage and recent transactions' })
  detail(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.cards.detail(id, this.uid(user));
  }

  @Get(':id/transactions/:authorizationId')
  @ApiOperation({
    summary: 'One purchase: its captures, what was refunded or disputed, and its timeline',
  })
  transaction(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('authorizationId', ParseUUIDPipe) authorizationId: string,
  ) {
    return this.cards.transaction(id, authorizationId, this.uid(user));
  }

  /**
   * The PAN and CVV.
   *
   * `@RequiresStepUp()` is the gate — the guard refuses a token without a recent
   * re-authentication before this method is entered. P05 §Security asks for
   * exactly this and it is the only route in the service that carries it.
   */
  @Post(':id/reveal')
  @HttpCode(200)
  @RequiresStepUp()
  // Every reveal of a PAN is recorded — never the PAN itself (see AuditInterceptor).
  @Audited('card.revealed')
  @ApiOperation({ summary: 'Reveal the card number and CVV (step-up required)' })
  reveal(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() _dto: RevealDto,
  ) {
    return this.cards.reveal(id, this.uid(user));
  }

  @Post(':id/freeze')
  @HttpCode(200)
  @ApiOperation({ summary: 'Freeze a card' })
  freeze(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.cards.setFrozen(id, this.uid(user), true);
  }

  @Post(':id/unfreeze')
  @HttpCode(200)
  @ApiOperation({ summary: 'Unfreeze a card' })
  unfreeze(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.cards.setFrozen(id, this.uid(user), false);
  }

  @Put(':id/controls')
  @ApiOperation({ summary: 'Channel toggles, international, blocked merchant types' })
  controls(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ControlsDto,
  ) {
    return this.cards.updateControls(id, this.uid(user), dto);
  }

  @Put(':id/limits')
  @ApiOperation({ summary: 'Replace the card’s spend limits' })
  limits(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetLimitsDto,
  ) {
    return this.cards.updateLimits(id, this.uid(user), dto.limits);
  }

  @Post(':id/pin')
  @HttpCode(200)
  @RequiresStepUp()
  @ApiOperation({ summary: 'Set or change the PIN (step-up required)' })
  pin(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetPinDto,
  ) {
    return this.cards.setPin(id, this.uid(user), dto.pin);
  }

  @Post(':id/order')
  @ApiOperation({ summary: 'Order the plastic and start delivery tracking' })
  order(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OrderPhysicalDto,
  ) {
    return this.cards.orderPhysical(id, this.uid(user), dto);
  }

  @Get(':id/order')
  @ApiOperation({ summary: 'Delivery tracking for the card’s latest order' })
  orderStatus(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.cards.orderFor(id, this.uid(user));
  }
}
