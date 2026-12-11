import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { MerchantAccess } from '../access/merchant-access.service.js';
import { uid } from '../merchants/merchants.controller.js';
import { parseMode } from '../acquiring/common.js';
import { ApiIdempotencyService } from '../acquiring/idempotency.service.js';
import { sendPdf, type HeaderSink } from '../invoicing/invoices.controller.js';
import { SettlementService } from './settlement.service.js';
import { WithdrawalsService } from './withdrawals.service.js';
import { StatementsService } from './statements.service.js';
import { TestSettlementRunDto, WithdrawDto } from './settlement.dto.js';

const MODE = { name: 'mode', required: false, enum: ['test', 'live'], description: 'Defaults to test' };

/**
 * Settlement and the balance in the portal (screens #23 Settlements, #24 Fee
 * statements, #25 Balance). `finance:read` to look — owner, admin, finance and
 * viewer; withdrawing is the owner's alone (`balance:withdraw`), confirmed with
 * step-up, and needs the business not to be suspended. A test-mode run on
 * demand is a sandbox tool, so it belongs to whoever manages the sandbox.
 */
@ApiTags('merchant-settlements')
@ApiBearerAuth()
@Controller('merchants/:merchantId')
export class SettlementsController {
  constructor(
    private readonly access: MerchantAccess,
    private readonly settlement: SettlementService,
    private readonly withdrawals: WithdrawalsService,
    private readonly statements: StatementsService,
    private readonly idempotency: ApiIdempotencyService,
  ) {}

  @Get('balance')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Available, withdrawable, settling, reserved, frozen and owed — per currency, with the schedule and a ledger reconciliation' })
  async balance(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Query('mode') mode?: string) {
    await this.access.require(merchantId, uid(user), 'finance:read');
    return this.settlement.balance(merchantId, parseMode(mode));
  }

  @Get('settlements')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Settlement runs, newest first' })
  async list(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('status') status?: string,
    @Query('asset') asset?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'finance:read');
    return this.settlement.list(merchantId, parseMode(mode), { status, asset, limit, cursor });
  }

  @Post('settlements/test-run')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Test mode: settle every test payment now (and release reserves, if asked)' })
  async testRun(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: TestSettlementRunDto,
    @Query('mode') mode?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'developers:manage');
    return this.settlement.testRun(merchant, parseMode(mode), { ...dto });
  }

  @Get('settlements/:settlementId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One run: the payments it settled, the reserves it released, the debts it repaid' })
  async get(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('settlementId', ParseUUIDPipe) settlementId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'finance:read');
    return this.settlement.get(merchantId, parseMode(mode), settlementId);
  }

  @Get('settlements/:settlementId/export')
  @ApiQuery(MODE)
  @ApiProduces('text/csv')
  @ApiOperation({ summary: 'Every line of one run as CSV, with its total' })
  async exportRun(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('settlementId', ParseUUIDPipe) settlementId: string,
    @Res({ passthrough: true }) res: HeaderSink,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'finance:read');
    return sendCsv(res, await this.settlement.exportCsv(merchantId, parseMode(mode), settlementId));
  }

  @Get('withdrawals')
  @ApiOperation({ summary: 'Withdrawals to the owner wallet, newest first (live money only)' })
  async withdrawalList(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'finance:read');
    return this.withdrawals.list(merchantId, { status, limit, cursor });
  }

  @Post('withdrawals')
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'Doc 12 §2: required on every money-moving POST. A retry with the same key and body returns the first answer' })
  @ApiOperation({ summary: 'Withdraw available money to the owner’s FinFusion wallet (owner, step-up, live)' })
  async withdraw(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Headers('idempotency-key') idem: string | undefined,
    @Body() dto: WithdrawDto,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.requireActive(merchantId, userId, 'balance:withdraw');
    // Before the idempotency key is claimed: "confirm it is you" is a question,
    // not an answer, and must not be what a retry after confirming gets back.
    if (user?.stepUp !== true) throw new DomainError(ErrorCode.STEP_UP_REQUIRED, 'Confirm it is you before withdrawing.');
    return this.idempotency.run(
      { merchantId, mode: 'live', route: 'withdrawals.create' },
      idem,
      dto,
      () => this.withdrawals.create(merchant, { userId, stepUp: true }, { ...dto }),
      // Required since the Phase 6 audit (doc 12 §2): a withdrawal moves money
      // (S29), and a double-click without a key withdrew twice.
      { required: true },
    );
  }

  @Get('statements')
  @ApiQuery(MODE)
  @ApiQuery({ name: 'from', required: false, description: 'First day, YYYY-MM-DD (UTC). Defaults to the 1st of this month' })
  @ApiQuery({ name: 'to', required: false, description: 'Last day, YYYY-MM-DD (UTC), inclusive. Defaults to today' })
  @ApiOperation({ summary: 'Fee statement and VAT-ready figures for a period, per currency' })
  async statement(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('asset') asset?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'finance:read');
    return this.statements.statement(merchant, parseMode(mode), { from, to, asset });
  }

  @Get('statements/export')
  @ApiQuery(MODE)
  @ApiQuery({ name: 'format', required: false, enum: ['csv', 'pdf'], description: 'Defaults to csv' })
  @ApiProduces('text/csv', 'application/pdf')
  @ApiOperation({ summary: 'The statement as CSV or PDF' })
  async exportStatement(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Res({ passthrough: true }) res: HeaderSink,
    @Query('mode') mode?: string,
    @Query('format') format?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('asset') asset?: string,
  ) {
    const { merchant } = await this.access.require(merchantId, uid(user), 'finance:read');
    if (format !== undefined && format !== 'csv' && format !== 'pdf') {
      throw new DomainError(ErrorCode.VALIDATION_ERROR, 'format must be csv or pdf', [{ field: 'format', issue: 'malformed' }]);
    }
    const q = { from, to, asset };
    if (format === 'pdf') return sendPdf(res, await this.statements.pdf(merchant, parseMode(mode), q));
    return sendCsv(res, await this.statements.csv(merchant, parseMode(mode), q));
  }
}

/** A CSV download: UTF-8 with a BOM, so a spreadsheet opens a business name in Urdu as Urdu. */
export function sendCsv(res: HeaderSink, out: { body: string; filename: string }): StreamableFile {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(out.body, 'utf8')]);
  res.set({
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${out.filename}"`,
    'content-length': String(bytes.length),
    'cache-control': 'private, no-store',
  });
  return new StreamableFile(bytes);
}
