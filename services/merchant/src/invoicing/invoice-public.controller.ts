import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Public, Throttle } from '@finfusion/platform';
import { InvoicesService } from './invoices.service.js';
import { PayInvoiceDto } from './invoices.dto.js';
import { sendPdf, type HeaderSink } from './invoices.controller.js';

/**
 * The customer's side of an invoice (`/api/v1/checkout/invoices/…`): the page
 * behind the link in the email or the in-app message, its PDF, and paying it.
 *
 * Public, like the hosted checkout: whoever holds the link sees the bill — the
 * token is 24 random base62 characters (≈143 bits), so the link *is* the
 * credential, as it is for every invoicing product. Paying a live invoice still
 * needs the payer's own FinFusion sign-in, at the checkout it opens.
 */
@ApiTags('checkout')
@Controller('checkout/invoices')
export class InvoicePublicController {
  constructor(private readonly invoices: InvoicesService) {}

  @Public()
  @Get(':token')
  @ApiOperation({ summary: 'An invoice as its customer sees it' })
  view(@Param('token') token: string) {
    return this.invoices.publicView(token);
  }

  @Public()
  @Get(':token/pdf')
  @ApiProduces('application/pdf')
  @ApiOperation({ summary: 'The invoice as a PDF' })
  async pdf(@Param('token') token: string, @Res({ passthrough: true }) res: HeaderSink) {
    return sendPdf(res, await this.invoices.publicPdf(token));
  }

  @Public()
  @Post(':token/pay')
  @HttpCode(201)
  // Opening a checkout is cheap for the caller and a row for us; a person pays
  // an invoice a handful of times, a script would try thousands.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Open a checkout for what is owed — or part of it, where the business allows' })
  pay(@Param('token') token: string, @Body() dto: PayInvoiceDto) {
    return this.invoices.openPayment(token, { amount: dto.amount });
  }
}
