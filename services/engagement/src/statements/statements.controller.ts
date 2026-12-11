import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { CurrentUser, Public, type AuthUser } from '@finfusion/platform';
import { uid } from '../common/query.js';
import type { HeaderSink } from '../agents/agents.controller.js';
import { StatementsService } from './statements.service.js';

export class MonthlyStatementDto {
  @ApiProperty({ example: 'PKR' }) @IsString() @MaxLength(10) asset!: string;
  @ApiProperty({ example: '2026-10', description: 'YYYY-MM; the current month is "to date"' }) @IsString() @Matches(/^\d{4}-\d{2}$/) month!: string;
}

export class TaxSummaryDto {
  @ApiProperty({ example: 'PKR' }) @IsString() @MaxLength(10) asset!: string;
  @ApiProperty({ example: '2026', description: 'The year the tax year starts: 2026 is 1 July 2026 - 30 June 2027' }) @IsString() @Matches(/^\d{4}$/) year!: string;
}

export class ProofOfFundsDto {
  @ApiProperty({ example: 'PKR' }) @IsString() @MaxLength(10) asset!: string;
  @ApiPropertyOptional({ example: 'Visa application' }) @IsOptional() @IsString() @MaxLength(120) purpose?: string;
  @ApiPropertyOptional({ example: 'Embassy of Canada, Islamabad' }) @IsOptional() @IsString() @MaxLength(120) addressee?: string;
}

/** Statements (web #63, mobile #49): monthly e-statements, the tax summary, proof-of-funds letters. */
@ApiTags('statements')
@ApiBearerAuth()
@Controller('statements')
export class StatementsController {
  constructor(private readonly statements: StatementsService) {}

  @Get()
  @ApiOperation({ summary: 'Your statements and letters, the months and tax years you can ask for' })
  list(@CurrentUser() user: AuthUser | undefined) {
    return this.statements.list(uid(user));
  }

  @Post('generate')
  @HttpCode(201)
  @ApiOperation({ summary: 'Make the e-statement for one wallet and one month (PDF, from the ledger)' })
  generate(@CurrentUser() user: AuthUser | undefined, @Body() dto: MonthlyStatementDto) {
    return this.statements.generateMonthly(uid(user), { ...dto });
  }

  @Post('tax-summary')
  @HttpCode(201)
  @ApiOperation({ summary: 'Make the tax-year summary for one wallet (PDF)' })
  taxSummary(@CurrentUser() user: AuthUser | undefined, @Body() dto: TaxSummaryDto) {
    return this.statements.taxSummary(uid(user), { ...dto });
  }

  @Get('tax-summary.csv')
  @ApiQuery({ name: 'asset', required: true })
  @ApiQuery({ name: 'year', required: true })
  @ApiOperation({ summary: 'The tax-year summary as CSV: the totals, then every line' })
  async taxCsv(@CurrentUser() user: AuthUser | undefined, @Res({ passthrough: true }) res: HeaderSink, @Query('asset') asset?: string, @Query('year') year?: string) {
    const { csv, fileName } = await this.statements.taxSummaryCsv(uid(user), { asset, year });
    res.set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${fileName}"`, 'cache-control': 'private, no-store' });
    return csv;
  }

  @Post('proof-of-funds')
  @HttpCode(201)
  @ApiOperation({ summary: 'A proof-of-funds letter for one wallet, with a reference anyone can verify (verified customers)' })
  proofOfFunds(@CurrentUser() user: AuthUser | undefined, @Body() dto: ProofOfFundsDto) {
    return this.statements.proofOfFunds(uid(user), { ...dto });
  }

  @Public()
  @Get('verify/:code')
  @ApiOperation({ summary: 'Check a proof-of-funds letter by its reference (public; shows only what the letter shows)' })
  verify(@Param('code') code: string) {
    return this.statements.verify(code);
  }

  @Get(':id/download')
  @ApiOperation({ summary: 'One of your statements or letters, as a PDF attachment' })
  async download(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Res({ passthrough: true }) res: HeaderSink) {
    const f = await this.statements.file(uid(user), id);
    res.set({
      'content-type': f.contentType,
      'content-disposition': `attachment; filename="${f.filename}"`,
      'content-length': String(f.body.length),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    return new StreamableFile(f.body);
  }
}
