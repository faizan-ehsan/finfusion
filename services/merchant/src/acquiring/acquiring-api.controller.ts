import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { ApiKeyGuard, CurrentApiKey, RequiresApiPermission } from '../api-keys/api-key.guard.js';
import type { ApiPrincipal } from '../api-keys/api-keys.service.js';
import { AcquiringService } from './acquiring.service.js';
import { CheckoutSessionsService } from './sessions.service.js';
import { RefundsService } from './refunds.service.js';
import { OrdersService } from './orders.service.js';
import { CustomersService } from './customers.service.js';
import { PaymentQueriesService } from './payment-queries.service.js';
import { ApiIdempotencyService } from './idempotency.service.js';
import { MandateChargeDto, CreateCheckoutSessionDto, MerchantCustomerDto, MerchantRefundDto } from './acquiring.dto.js';
import type { AcquiringActor } from './common.js';

const IDEMPOTENCY = {
  name: 'Idempotency-Key',
  required: false,
  description: 'A retry with the same key and body returns the first answer instead of doing the work again.',
};

function actor(key: ApiPrincipal): AcquiringActor {
  return { kind: 'api_key', id: key.apiKeyId };
}

/**
 * The merchant server API for acquiring (P06 §API): checkout sessions, charges
 * on saved methods, refunds, orders, customers and the event log.
 *
 * Every route acts as the key's merchant **in the key's mode** — a test key
 * sees and creates test objects only — and needs the key permission it names.
 * Authentication is `ApiKeyGuard`'s HMAC signature; there is no user token.
 */
@ApiTags('merchant-api')
@ApiHeader({ name: 'X-FF-Key', required: true })
@ApiHeader({ name: 'X-FF-Timestamp', required: true })
@ApiHeader({ name: 'X-FF-Nonce', required: true })
@ApiHeader({ name: 'X-FF-Signature', required: true })
@Public()
@SkipThrottle()
@UseGuards(ApiKeyGuard)
@Controller('merchant-api')
export class AcquiringApiController {
  constructor(
    private readonly sessions: CheckoutSessionsService,
    private readonly acquiring: AcquiringService,
    private readonly refunds: RefundsService,
    private readonly orders: OrdersService,
    private readonly customers: CustomersService,
    private readonly queries: PaymentQueriesService,
    private readonly idempotency: ApiIdempotencyService,
  ) {}

  // --- Checkout sessions ------------------------------------------------------------------

  @Post('checkout/sessions')
  @RequiresApiPermission('checkout:write')
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Create a hosted checkout session; send the customer to its `url`' })
  createSession(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: CreateCheckoutSessionDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'checkout.sessions.create' },
      idem,
      dto,
      () => this.sessions.create(key.merchant, key.mode, dto, { source: 'api', createdBy: { kind: 'api_key', id: key.apiKeyId } }),
      { required: false },
    );
  }

  @Get('checkout/sessions')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'Checkout sessions, newest first' })
  listSessions(@CurrentApiKey() key: ApiPrincipal, @Query('limit') limit?: string, @Query('cursor') cursor?: string, @Query('status') status?: string) {
    return this.sessions.list(key.merchant.id, key.mode, { limit, cursor, status });
  }

  @Get('checkout/sessions/:id')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'One checkout session — poll it, or better, listen for checkout.session.completed' })
  session(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.sessions.get(key.merchant.id, key.mode, id);
  }

  @Post('checkout/sessions/:id/expire')
  @HttpCode(200)
  @RequiresApiPermission('checkout:write')
  @ApiOperation({ summary: 'Close an unpaid session early (a cancelled order)' })
  expire(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.sessions.expire(key.merchant.id, key.mode, id);
  }

  // --- Payments -----------------------------------------------------------------------------

  @Post('payments/charge')
  @HttpCode(200)
  @RequiresApiPermission('payments:write')
  @ApiHeader({ ...IDEMPOTENCY, required: true })
  @ApiOperation({
    summary: 'Charge a customer’s saved payment method, without them present',
    description: 'Answers with the payment whatever happened: `status: failed` with a reason is an answer, not an error. Idempotency-Key required.',
  })
  charge(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: MandateChargeDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'payments.charge' },
      idem,
      dto,
      () => this.acquiring.charge(key.merchant, key.mode, dto),
      { required: true },
    );
  }

  @Get('payments')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'Payments, newest first; filter by status, method or customer' })
  payments(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('status') status?: string,
    @Query('method') method?: string,
    @Query('customerId') customerId?: string,
  ) {
    return this.queries.list(key.merchant.id, key.mode, { limit, cursor, status, method, customerId });
  }

  @Get('payments/:id')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'One payment, with its refunds and order' })
  payment(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.detail(key.merchant.id, key.mode, id);
  }

  // --- Refunds ------------------------------------------------------------------------------

  @Post('refunds')
  @RequiresApiPermission('refunds:write')
  @ApiHeader({ ...IDEMPOTENCY, required: true })
  @ApiOperation({
    summary: 'Refund a payment in full or in part',
    description:
      'The fee comes back in proportion (ADR-014 §2). Refused with `insufficient_funds` and the amount you are short when your balance cannot cover it. Idempotency-Key required.',
  })
  refund(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: MerchantRefundDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'refunds.create' },
      idem,
      dto,
      () => this.refunds.create(key.merchant, key.mode, dto, actor(key)),
      { required: true },
    );
  }

  @Get('refunds')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'Refunds, newest first' })
  listRefunds(@CurrentApiKey() key: ApiPrincipal, @Query('limit') limit?: string, @Query('cursor') cursor?: string, @Query('status') status?: string) {
    return this.refunds.list(key.merchant.id, key.mode, { limit, cursor, status });
  }

  @Get('refunds/:id')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'One refund' })
  getRefund(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.refunds.get(key.merchant.id, key.mode, id);
  }

  // --- Orders -------------------------------------------------------------------------------

  @Get('orders')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'Orders, newest first; `reference` finds yours' })
  listOrders(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('fulfillment') fulfillment?: string,
    @Query('reference') reference?: string,
  ) {
    return this.orders.list(key.merchant.id, key.mode, { limit, cursor, fulfillment, search: reference });
  }

  @Get('orders/:id')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'One order: items, payment, refunds, customer, fulfilment' })
  order(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.get(key.merchant.id, key.mode, id);
  }

  // --- Customers and saved methods ----------------------------------------------------------

  @Post('customers')
  @RequiresApiPermission('customers:write')
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Create a customer record' })
  createCustomer(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: MerchantCustomerDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'customers.create' },
      idem,
      dto,
      () => this.customers.create(key.merchant.id, key.mode, dto),
      { required: false },
    );
  }

  @Get('customers')
  @RequiresApiPermission('customers:read')
  @ApiOperation({ summary: 'Customers, newest first; filter by email' })
  listCustomers(@CurrentApiKey() key: ApiPrincipal, @Query('limit') limit?: string, @Query('cursor') cursor?: string, @Query('email') email?: string) {
    return this.customers.list(key.merchant.id, key.mode, { limit, cursor, email });
  }

  @Get('customers/:id')
  @RequiresApiPermission('customers:read')
  @ApiOperation({ summary: 'One customer' })
  customer(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.get(key.merchant.id, key.mode, id);
  }

  @Patch('customers/:id')
  @RequiresApiPermission('customers:write')
  @ApiOperation({ summary: 'Update a customer record' })
  updateCustomer(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MerchantCustomerDto) {
    return this.customers.update(key.merchant.id, key.mode, id, dto);
  }

  @Get('customers/:id/mandates')
  @RequiresApiPermission('customers:read')
  @ApiOperation({ summary: 'A customer’s saved payment methods' })
  async mandates(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return wholeList(await this.customers.mandatesFor(key.merchant.id, key.mode, id));
  }

  @Post('mandates/:id/revoke')
  @HttpCode(200)
  @RequiresApiPermission('customers:write')
  @ApiOperation({ summary: 'Stop charging a saved method' })
  revokeMandate(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.revokeByMerchant(key.merchant.id, key.mode, id);
  }

  // --- Events -------------------------------------------------------------------------------

  @Get('events')
  @RequiresApiPermission('payments:read')
  @ApiOperation({ summary: 'The event log — what webhooks deliver, for polling or catching up' })
  events(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('type') type?: string,
    @Query('objectId') objectId?: string,
  ) {
    return this.queries.events(key.merchant.id, key.mode, { limit, cursor, type, objectId });
  }
}
