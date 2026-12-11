import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { ApiKeyGuard, CurrentApiKey, RequiresApiPermission } from '../api-keys/api-key.guard.js';
import type { ApiPrincipal } from '../api-keys/api-keys.service.js';
import { ApiIdempotencyService } from '../acquiring/idempotency.service.js';
import { InvoicesService, type InvoiceActor } from './invoices.service.js';
import { CreateInvoiceDto, ManualInvoicePaymentDto, VoidInvoiceDto } from './invoices.dto.js';
import { sendPdf, type HeaderSink } from './invoices.controller.js';

function actor(key: ApiPrincipal): InvoiceActor {
  return { kind: 'api_key', id: key.apiKeyId };
}

/**
 * Invoicing on the merchant server API (P06 §API: `POST /invoices`): a
 * business's own system raises, sends, chases and voids invoices, records money
 * received another way, and fetches the PDF. Every route acts in the key's mode
 * and needs the key permission it names.
 */
@ApiTags('merchant-api')
@ApiHeader({ name: 'X-FF-Key', required: true })
@ApiHeader({ name: 'X-FF-Timestamp', required: true })
@ApiHeader({ name: 'X-FF-Nonce', required: true })
@ApiHeader({ name: 'X-FF-Signature', required: true })
@Public()
@SkipThrottle()
@UseGuards(ApiKeyGuard)
@Controller('merchant-api/invoices')
export class InvoicesApiController {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly idempotency: ApiIdempotencyService,
  ) {}

  @Post()
  @RequiresApiPermission('invoices:write')
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'A retry with the same key and body returns the first answer' })
  @ApiOperation({ summary: 'Create an invoice; send: true issues it at once' })
  create(@CurrentApiKey() key: ApiPrincipal, @Headers('idempotency-key') idem: string | undefined, @Body() dto: CreateInvoiceDto) {
    return this.idempotency.run(
      { merchantId: key.merchant.id, mode: key.mode, route: 'invoices.create' },
      idem,
      dto,
      () => this.invoices.create(key.merchant, key.mode, actor(key), { ...dto }),
      { required: false },
    );
  }

  @Get()
  @RequiresApiPermission('invoices:read')
  @ApiOperation({ summary: 'Invoices, newest first' })
  list(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.invoices.list(key.merchant.id, key.mode, { status, customerId, limit, cursor });
  }

  @Get(':id')
  @RequiresApiPermission('invoices:read')
  @ApiOperation({ summary: 'One invoice with its payments and timeline' })
  get(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.get(key.merchant.id, key.mode, id);
  }

  @Post(':id/send')
  @HttpCode(200)
  @RequiresApiPermission('invoices:write')
  @ApiOperation({ summary: 'Issue a draft' })
  send(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.send(key.merchant, key.mode, actor(key), id);
  }

  @Post(':id/remind')
  @HttpCode(200)
  @RequiresApiPermission('invoices:write')
  @ApiOperation({ summary: 'Remind the customer now' })
  remind(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.remind(key.merchant, key.mode, actor(key), id);
  }

  @Post(':id/void')
  @HttpCode(200)
  @RequiresApiPermission('invoices:write')
  @ApiOperation({ summary: 'Void an invoice nothing has been paid against' })
  void(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VoidInvoiceDto) {
    return this.invoices.void(key.merchant, key.mode, actor(key), id, dto.reason);
  }

  @Post(':id/payments')
  @HttpCode(201)
  @RequiresApiPermission('invoices:write')
  @ApiOperation({ summary: 'Record money received another way' })
  recordPayment(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ManualInvoicePaymentDto) {
    return this.invoices.recordManualPayment(key.merchant, key.mode, actor(key), id, { ...dto });
  }

  @Get(':id/pdf')
  @RequiresApiPermission('invoices:read')
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'The invoice as a PDF' })
  async pdf(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string, @Res({ passthrough: true }) res: HeaderSink) {
    return sendPdf(res, await this.invoices.pdf(key.merchant, key.mode, id));
  }
}
