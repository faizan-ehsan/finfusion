import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, type AuthUser } from '@finfusion/platform';
import { limitedList } from '@finfusion/dto';
import { uid } from '../merchants/merchants.controller.js';
import { AcquiringService } from './acquiring.service.js';
import { CheckoutPageService } from './checkout-page.service.js';
import { CustomersService, MINE_LIMIT } from './customers.service.js';
import { LinksService } from './links.service.js';
import { CheckoutOpenAmountDto, CheckoutPayDto, CheckoutTestConfirmDto, CheckoutTestPayDto } from './acquiring.dto.js';

/**
 * The customer's side of a FinFusion checkout (M06): the hosted page's API,
 * payment links, pay buttons, and the payment methods a customer has let
 * businesses keep.
 *
 * The public routes keep the platform's per-IP rate limit — they are the ones
 * a stranger can reach — and expose only what the page shows. Paying a live
 * checkout needs the customer's own sign-in: FinFusion checkout is closed-loop,
 * wallet or FinFusion card, so every live payer is an account holder whose
 * limits, controls and 3-D Secure apply.
 */
@ApiTags('checkout')
@Controller('checkout')
export class CheckoutController {
  constructor(
    private readonly page: CheckoutPageService,
    private readonly acquiring: AcquiringService,
    private readonly links: LinksService,
    private readonly customers: CustomersService,
  ) {}

  @Public()
  @Get('sessions/:id')
  @ApiOperation({ summary: 'What the hosted checkout shows: the business, the amount, the methods, and where a payment stands' })
  session(@Param('id', ParseUUIDPipe) id: string) {
    return this.page.view(id);
  }

  @ApiBearerAuth()
  @Post('sessions/:id/pay')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Pay a live checkout with your FinFusion wallet or card',
    description:
      'Answers with the attempt, the session and any next action (3-D Secure). A refusal keeps its own code — ' +
      '`step_up_required`, `declined` with the card’s issue, `limit_exceeded`, `insufficient_funds` — and the checkout stays open for another try.',
  })
  pay(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CheckoutPayDto) {
    return this.acquiring.pay(id, { userId: uid(user), tier: user?.tier, stepUp: user?.stepUp === true }, dto);
  }

  @ApiBearerAuth()
  @Post('sessions/:id/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'After answering 3-D Secure, finish the card payment' })
  confirm(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.acquiring.confirm(id, uid(user));
  }

  @Public()
  @Post('sessions/:id/test-pay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pay a test-mode checkout with a chosen outcome — no sign-in, no money' })
  testPay(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CheckoutTestPayDto) {
    return this.acquiring.testPay(id, dto);
  }

  @Public()
  @Post('sessions/:id/test-confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Answer a test-mode 3-D Secure challenge (code 424242, or deny)' })
  testConfirm(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CheckoutTestConfirmDto) {
    return this.acquiring.testConfirm(id, dto);
  }

  @Public()
  @Get('links/:slug')
  @ApiOperation({ summary: 'A payment link or static QR code: what it is for and how much' })
  link(@Param('slug') slug: string) {
    return this.links.publicLink(slug);
  }

  @Public()
  @Post('links/:slug/sessions')
  @HttpCode(201)
  @ApiOperation({ summary: 'Open a checkout from a payment link (the amount, if the link lets the customer choose it)' })
  openLink(@Param('slug') slug: string, @Body() dto: CheckoutOpenAmountDto) {
    return this.links.openLink(slug, dto);
  }

  @Public()
  @Get('buttons/:id')
  @ApiOperation({ summary: 'A pay button’s public configuration, for the JS SDK' })
  button(@Param('id', ParseUUIDPipe) id: string, @Headers('origin') origin: string | undefined) {
    return this.links.publicButton(id, origin);
  }

  @Public()
  @Post('buttons/:id/sessions')
  @HttpCode(201)
  @ApiOperation({ summary: 'A click on a pay button: open a checkout at the button’s price' })
  buttonSession(@Param('id', ParseUUIDPipe) id: string, @Headers('origin') origin: string | undefined, @Body() dto: CheckoutOpenAmountDto) {
    return this.links.buttonSession(id, origin, dto);
  }

  @ApiBearerAuth()
  @Get('mandates')
  @ApiOperation({ summary: 'Businesses you have let charge you without you present' })
  async mandates(@CurrentUser() user: AuthUser | undefined) {
    return limitedList(await this.customers.mine(uid(user)), MINE_LIMIT);
  }

  @ApiBearerAuth()
  @Post('mandates/:id/revoke')
  @HttpCode(200)
  @ApiOperation({ summary: 'Stop a business charging you — takes effect at once' })
  revokeMandate(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.revokeMine(uid(user), id);
  }
}
