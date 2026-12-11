import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { MerchantAccess } from '../access/merchant-access.service.js';
import { uid } from '../merchants/merchants.controller.js';
import { CheckoutSessionsService } from './sessions.service.js';
import { RefundsService } from './refunds.service.js';
import { OrdersService } from './orders.service.js';
import { CustomersService } from './customers.service.js';
import { PaymentQueriesService } from './payment-queries.service.js';
import { LinksService } from './links.service.js';
import { CheckoutSettingsService } from './settings.service.js';
import { SandboxClock } from './sandbox-clock.js';
import { ApiIdempotencyService } from './idempotency.service.js';
import { parseMode } from './common.js';
import {
  PayButtonDto,
  CheckoutSettingsDto,
  CreateCheckoutSessionDto,
  MerchantCustomerDto,
  OrderFulfillmentDto,
  MerchantLinkDto,
  MerchantOrderNoteDto,
  MerchantPortalRefundDto,
  MerchantPosSessionDto,
} from './acquiring.dto.js';

const MODE = { name: 'mode', required: false, enum: ['test', 'live'], description: 'Defaults to test' };

/**
 * The merchant portal's acquiring routes (JWT): payments, refunds, orders,
 * customers, checkout sessions, links, buttons, the point of sale, checkout
 * settings — every one through `MerchantAccess`, so a
 * stranger's merchant id is a 404 and a teammate without the permission is a
 * 403 that says which one (P06 §Security: IDOR across merchants).
 */
@ApiTags('merchant-acquiring')
@ApiBearerAuth()
@Controller('merchants/:merchantId')
export class AcquiringPortalController {
  constructor(
    private readonly access: MerchantAccess,
    private readonly sessions: CheckoutSessionsService,
    private readonly refunds: RefundsService,
    private readonly orders: OrdersService,
    private readonly customers: CustomersService,
    private readonly queries: PaymentQueriesService,
    private readonly links: LinksService,
    private readonly settings: CheckoutSettingsService,
    private readonly clock: SandboxClock,
    private readonly idempotency: ApiIdempotencyService,
  ) {}

  // --- Payments and refunds ------------------------------------------------------------------

  @Get('payments')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Payments, newest first; filter by status, method, customer or search' })
  async payments(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('status') status?: string,
    @Query('method') method?: string,
    @Query('customerId') customerId?: string,
    @Query('search') search?: string,
    @Query('source') source?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.queries.list(merchantId, parseMode(mode), { limit, cursor, status, method, customerId, search, source, from, to });
  }

  @Get('overview')
  @ApiQuery(MODE)
  @ApiQuery({ name: 'days', required: false, enum: ['7', '30', '90'], description: 'UTC days up to and including today; 30 by default' })
  @ApiOperation({ summary: 'The dashboard: volume, success rate, fees, refunds and a daily series per currency, new customers, the latest payments' })
  async overview(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('days') days?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.queries.overview(merchantId, parseMode(mode), { days });
  }

  @Get('payments/:paymentId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One payment with its refunds, order and customer' })
  async payment(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.queries.detail(merchantId, parseMode(mode), paymentId);
  }

  @Post('payments/:paymentId/refunds')
  @ApiQuery(MODE)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Doc 12 §2: a retry with the same key and body returns the first refund instead of refunding twice.',
  })
  @ApiOperation({ summary: 'Refund a payment in full or in part (live refunds need a step-up)' })
  async refund(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body() dto: MerchantPortalRefundDto,
    @Headers('idempotency-key') idem: string | undefined,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'payments:refund');
    const m = parseMode(mode);
    // The same store, and the same rules, as the server API's refunds — scoped
    // apart by route, so a key a shop's backend used cannot collide with one the
    // portal sent.
    return this.idempotency.run(
      { merchantId: merchant.id, mode: m, route: 'portal.refunds.create' },
      idem,
      { ...dto, paymentId },
      () => this.refunds.create(merchant, m, { ...dto, paymentId }, { kind: 'user', id: userId, stepUp: user?.stepUp === true }),
      { required: true },
    );
  }

  @Get('refunds')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Refunds, newest first' })
  async listRefunds(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('status') status?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.refunds.list(merchantId, parseMode(mode), { limit, cursor, status });
  }

  // --- Orders -------------------------------------------------------------------------------

  @Get('orders')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Orders, newest first; filter by fulfilment or search by reference' })
  async listOrders(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('fulfillment') fulfillment?: string,
    @Query('search') search?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.orders.list(merchantId, parseMode(mode), { limit, cursor, fulfillment, search });
  }

  @Get('orders/:orderId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One order: items, payment, refunds, customer, fulfilment and notes' })
  async order(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.orders.get(merchantId, parseMode(mode), orderId);
  }

  @Post('orders/:orderId/fulfillment')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Mark an order fulfilled, unfulfilled or cancelled' })
  async fulfil(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: OrderFulfillmentDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'orders:write');
    return this.orders.setFulfillment(merchantId, parseMode(mode), orderId, dto.status, { kind: 'user', id: userId });
  }

  @Post('orders/:orderId/notes')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Add a note to an order' })
  async note(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() dto: MerchantOrderNoteDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'orders:write');
    return this.orders.addNote(merchantId, parseMode(mode), orderId, dto.text, { kind: 'user', id: userId });
  }

  // --- Customers ----------------------------------------------------------------------------

  @Get('customers')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Customers, newest first; search by name, email or your reference' })
  async listCustomers(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('search') search?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'customers:read');
    return this.customers.list(merchantId, parseMode(mode), { limit, cursor, search });
  }

  @Post('customers')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Add a customer' })
  async createCustomer(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: MerchantCustomerDto,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'customers:write');
    return this.customers.create(merchantId, parseMode(mode), dto);
  }

  @Get('customers/:customerId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One customer, with their saved payment methods' })
  async customer(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'customers:read');
    const m = parseMode(mode);
    const [customer, mandates] = await Promise.all([
      this.customers.get(merchantId, m, customerId),
      this.customers.mandatesFor(merchantId, m, customerId),
    ]);
    return { ...customer, mandates };
  }

  @Patch('customers/:customerId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Edit a customer' })
  async updateCustomer(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Body() dto: MerchantCustomerDto,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'customers:write');
    return this.customers.update(merchantId, parseMode(mode), customerId, dto);
  }

  @Post('mandates/:mandateId/revoke')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Stop charging a customer’s saved payment method' })
  async revokeMandate(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('mandateId', ParseUUIDPipe) mandateId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'customers:write');
    return this.customers.revokeByMerchant(merchantId, parseMode(mode), mandateId);
  }

  // --- Checkout sessions ---------------------------------------------------------------------

  @Get('checkout/sessions')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Checkout sessions, newest first' })
  async listSessions(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('status') status?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.sessions.list(merchantId, parseMode(mode), { limit, cursor, status });
  }

  @Post('checkout/sessions')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Request a payment: a checkout link to send a customer' })
  async createSession(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: CreateCheckoutSessionDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'checkout:manage');
    return this.sessions.create(merchant, parseMode(mode), dto, { source: 'checkout', createdBy: { kind: 'user', id: userId } });
  }

  @Get('checkout/sessions/:sessionId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One checkout session' })
  async session(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'payments:read');
    return this.sessions.get(merchantId, parseMode(mode), sessionId);
  }

  @Post('checkout/sessions/:sessionId/expire')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Close an unpaid session early' })
  async expire(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'checkout:manage');
    return this.sessions.expire(merchantId, parseMode(mode), sessionId);
  }

  // --- Links, static QR and buttons ------------------------------------------------------------

  @Get('links')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Payment links and static QR codes' })
  async listLinks(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'merchant:read');
    return this.links.listLinks(merchantId, parseMode(mode), { limit, cursor });
  }

  @Post('links')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Create a payment link or a static QR code' })
  async createLink(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: MerchantLinkDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'checkout:manage');
    return this.links.createLink(merchant, parseMode(mode), userId, { ...dto });
  }

  @Get('links/:linkId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One payment link' })
  async link(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'merchant:read');
    return this.links.getLink(merchantId, parseMode(mode), linkId);
  }

  @Patch('links/:linkId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Edit or switch off a payment link' })
  async updateLink(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('linkId', ParseUUIDPipe) linkId: string,
    @Body() dto: MerchantLinkDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'checkout:manage');
    return this.links.updateLink(merchantId, parseMode(mode), linkId, userId, { ...dto });
  }

  @Get('buttons')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Pay buttons' })
  async listButtons(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'merchant:read');
    return this.links.listButtons(merchantId, parseMode(mode), { limit, cursor });
  }

  @Post('buttons')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Create a pay button for the JS SDK' })
  async createButton(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: PayButtonDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'checkout:manage');
    return this.links.createButton(merchant, parseMode(mode), userId, { ...dto });
  }

  @Patch('buttons/:buttonId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Edit or switch off a pay button' })
  async updateButton(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('buttonId', ParseUUIDPipe) buttonId: string,
    @Body() dto: PayButtonDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'checkout:manage');
    return this.links.updateButton(merchantId, parseMode(mode), buttonId, userId, { ...dto });
  }

  // --- Point of sale ----------------------------------------------------------------------------

  @Post('pos/sessions')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Take an in-store payment: a 15-minute checkout to show as a QR code' })
  async posSession(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: MerchantPosSessionDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'pos:operate');
    return this.links.posSession(merchant, parseMode(mode), userId, { ...dto });
  }

  @Get('pos/sessions/:sessionId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Where an in-store payment stands — the till polls this' })
  async posStatus(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'pos:operate');
    return this.sessions.get(merchantId, parseMode(mode), sessionId);
  }

  @Post('pos/sessions/:sessionId/cancel')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Call off an unpaid in-store payment — the till’s QR code stops working' })
  async posCancel(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'pos:operate');
    return this.links.posCancel(merchantId, parseMode(mode), sessionId);
  }

  // --- Settings ------------------------------------------------------------------

  @Get('checkout-settings')
  @ApiOperation({ summary: 'Checkout branding and behaviour' })
  async getSettings(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string) {
    await this.access.require(merchantId, uid(user), 'merchant:read');
    return { ...(await this.settings.get(merchantId)), settlementDaySeconds: this.clock.dayLengthSeconds };
  }

  @Put('checkout-settings')
  @ApiOperation({ summary: 'Change checkout branding and behaviour' })
  async putSettings(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: CheckoutSettingsDto,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'checkout:manage');
    return this.settings.put(merchantId, userId, { ...dto });
  }

  @Get('customers/:customerId/mandates')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'A customer’s saved payment methods' })
  async mandates(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'customers:read');
    return wholeList(await this.customers.mandatesFor(merchantId, parseMode(mode), customerId));
  }
}
