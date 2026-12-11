import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { MerchantAccess } from '../access/merchant-access.service.js';
import { uid } from '../merchants/merchants.controller.js';
import { parseMode } from '../acquiring/common.js';
import { InvoicesService } from './invoices.service.js';
import { CreateInvoiceDto, InvoiceTemplateDto, ManualInvoicePaymentDto, UpdateInvoiceDto, VoidInvoiceDto } from './invoices.dto.js';

const MODE = { name: 'mode', required: false, enum: ['test', 'live'], description: 'Defaults to test' };

/** The one thing the PDF routes need from the response — headers — without depending on Express's types. */
export interface HeaderSink {
  set(headers: Record<string, string>): unknown;
}

/**
 * Invoicing in the portal (screens #15–#18): the list and its totals, the
 * editor, sending and reminding, voiding, payments received another way, the
 * PDF, and templates. `invoices:read` to look, `invoices:write` to change;
 * creating or sending needs the business not to be suspended.
 */
@ApiTags('merchant-invoicing')
@ApiBearerAuth()
@Controller('merchants/:merchantId')
export class InvoicesController {
  constructor(
    private readonly access: MerchantAccess,
    private readonly invoices: InvoicesService,
  ) {}

  @Get('invoices')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Invoices, newest first; status may also be overdue or outstanding' })
  async list(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'invoices:read');
    return this.invoices.list(merchantId, parseMode(mode), { status, customerId, search, limit, cursor });
  }

  @Get('invoices-summary')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Outstanding, overdue and paid in the last 30 days, per currency' })
  async summary(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Query('mode') mode?: string) {
    await this.access.require(merchantId, uid(user), 'invoices:read');
    return this.invoices.summary(merchantId, parseMode(mode));
  }

  @Post('invoices')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Create an invoice — a draft, or sent at once with send: true' })
  async create(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: CreateInvoiceDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'invoices:write');
    return this.invoices.create(merchant, parseMode(mode), { kind: 'user', id: userId }, { ...dto });
  }

  @Get('invoices/:invoiceId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One invoice with its payments and its timeline' })
  async get(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'invoices:read');
    return this.invoices.get(merchantId, parseMode(mode), invoiceId);
  }

  @Patch('invoices/:invoiceId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Edit a draft' })
  async update(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Body() dto: UpdateInvoiceDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'invoices:write');
    return this.invoices.update(merchant, parseMode(mode), { kind: 'user', id: userId }, invoiceId, { ...dto });
  }

  @Delete('invoices/:invoiceId')
  @HttpCode(204)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Delete a draft' })
  async remove(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Query('mode') mode?: string,
  ): Promise<void> {
    await this.access.require(merchantId, uid(user), 'invoices:write');
    await this.invoices.remove(merchantId, parseMode(mode), invoiceId);
  }

  @Post('invoices/:invoiceId/send')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Issue it: a number, the payment link, and — in live mode — the customer is told' })
  async send(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'invoices:write');
    return this.invoices.send(merchant, parseMode(mode), { kind: 'user', id: userId }, invoiceId);
  }

  @Post('invoices/:invoiceId/remind')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Remind the customer now (at most every ten minutes)' })
  async remind(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'invoices:write');
    return this.invoices.remind(merchant, parseMode(mode), { kind: 'user', id: userId }, invoiceId);
  }

  @Post('invoices/:invoiceId/void')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Void an invoice nothing has been paid against' })
  async void(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Body() dto: VoidInvoiceDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'invoices:write');
    return this.invoices.void(merchant, parseMode(mode), { kind: 'user', id: userId }, invoiceId, dto.reason);
  }

  @Post('invoices/:invoiceId/payments')
  @HttpCode(201)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Record money received another way — cash, a bank transfer' })
  async recordPayment(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Body() dto: ManualInvoicePaymentDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'invoices:write');
    return this.invoices.recordManualPayment(merchant, parseMode(mode), { kind: 'user', id: userId }, invoiceId, { ...dto });
  }

  @Delete('invoices/:invoiceId/payments/:invoicePaymentId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Take back a payment recorded by mistake (recorded ones only)' })
  async removePayment(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Param('invoicePaymentId', ParseUUIDPipe) invoicePaymentId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'invoices:write');
    return this.invoices.removeManualPayment(merchant, parseMode(mode), { kind: 'user', id: userId }, invoiceId, invoicePaymentId);
  }

  @Get('invoices/:invoiceId/pdf')
  @ApiQuery(MODE)
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'The invoice as a PDF' })
  async pdf(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('invoiceId', ParseUUIDPipe) invoiceId: string,
    @Res({ passthrough: true }) res: HeaderSink,
    @Query('mode') mode?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'invoices:read');
    const out = await this.invoices.pdf(merchant, parseMode(mode), invoiceId);
    return sendPdf(res, out);
  }

  // --- Templates ----------------------------------------------------------------------

  @Get('invoice-templates')
  @ApiOperation({ summary: 'Saved invoice templates' })
  async templates(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string) {
    await this.access.require(merchantId, uid(user), 'invoices:read');
    return wholeList(await this.invoices.listTemplates(merchantId));
  }

  @Post('invoice-templates')
  @ApiOperation({ summary: 'Save a template' })
  async createTemplate(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Body() dto: InvoiceTemplateDto) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'invoices:write');
    return this.invoices.createTemplate(merchant, { kind: 'user', id: userId }, { ...dto });
  }

  @Get('invoice-templates/:templateId')
  @ApiOperation({ summary: 'One template' })
  async template(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('templateId', ParseUUIDPipe) templateId: string,
  ) {
    await this.access.require(merchantId, uid(user), 'invoices:read');
    return this.invoices.getTemplate(merchantId, templateId);
  }

  @Patch('invoice-templates/:templateId')
  @ApiOperation({ summary: 'Change a template; invoices already made from it are unchanged' })
  async updateTemplate(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Body() dto: InvoiceTemplateDto,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'invoices:write');
    return this.invoices.updateTemplate(merchant, templateId, { ...dto });
  }

  @Delete('invoice-templates/:templateId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a template' })
  async deleteTemplate(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('templateId', ParseUUIDPipe) templateId: string,
  ): Promise<void> {
    await this.access.require(merchantId, uid(user), 'invoices:write');
    await this.invoices.deleteTemplate(merchantId, templateId);
  }
}

/** Sets the headers a PDF download needs and hands Nest the bytes. */
export function sendPdf(res: HeaderSink, out: { body: Buffer; filename: string; etag: string }): StreamableFile {
  res.set({
    'content-type': 'application/pdf',
    'content-disposition': `inline; filename="${out.filename}"`,
    'content-length': String(out.body.length),
    etag: out.etag,
    // It changes with every payment; a business's bill to its customer is not for shared caches.
    'cache-control': 'private, no-cache',
  });
  return new StreamableFile(out.body);
}
