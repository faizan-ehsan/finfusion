import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, Throttle, type AuthUser } from '@finfusion/platform';
import { PayoutsService } from './payouts.service.js';
import {
 ApproveBatchDto,
  CreatePayoutBatchDto,
  CsvPayoutBatchDto,
} from './payouts.dto.js';

/** The slice of Express's `Response` this controller touches. */
interface HttpResponse {
  set(headers: Record<string, string>): void;
}

function requireKey(key?: string): string {
  if (!key || key.length < 8) {
    throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
  }
  return key;
}

@ApiTags('payouts')
@ApiBearerAuth()
@Controller('payouts')
export class PayoutsController {
  constructor(private readonly payouts: PayoutsService) {}

  /**
   * Creates a batch from JSON rows.
   *
   * Throttled hard, and not only for load. Validating a batch resolves every
   * recipient in it, so an unthrottled endpoint is a way to ask "do these ten
   * thousand phone numbers belong to FinFusion users?" repeatedly. Bounded at
   * 10k rows per batch and a handful of batches per minute, that stops being a
   * practical enumeration tool — see ADR-011.
   */
  @Post('batches')
  @HttpCode(201)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Create a payout batch from JSON rows' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreatePayoutBatchDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.payouts.createFromRows(this.ctx(user, key), dto);
  }

  @Post('batches/csv')
  @HttpCode(201)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Create a payout batch from a CSV file' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  createCsv(
    @CurrentUser() user: AuthUser,
    @Body() dto: CsvPayoutBatchDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.payouts.createFromCsv(this.ctx(user, key), dto);
  }

  @Get('batches')
  @ApiOperation({ summary: 'Batches this account has created' })
  async list(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.payouts.list(user.sub, limit ? Number(limit) : 20);
  }

  // `batches/:id` and its sub-paths are all deeper than the literals above, so
  // nothing here can shadow anything else.

  @Get('batches/:id')
  @ApiOperation({ summary: 'One batch, with counts and validation errors' })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.get(user.sub, id);
  }

  @Get('batches/:id/items')
  @ApiOperation({ summary: 'Per-item status (screen 47)' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'offset', required: false })
  async items(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.payouts.items(
        user.sub,
        id,
        limit ? Number(limit) : 100,
        offset ? Number(offset) : 0,
      );
  }

  /**
   * The reconciliation report, as a file.
   *
   * `text/csv` with a filename, because the thing a finance team does with this
   * is open it next to their own ledger. The JSON summary rides in headers so a
   * client can show the totals without parsing the body.
   */
  @Get('batches/:id/reconciliation')
  @ApiOperation({ summary: 'Download the reconciliation report' })
  async reconciliation(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: HttpResponse,
  ) {
    const report = await this.payouts.reconciliation(user.sub, id);
    res.set({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${report.filename}"`,
      // Summary as headers so a progress screen can show totals without
      // downloading and parsing the whole file.
      'x-payout-paid': report.summary.paid,
      'x-payout-failed': report.summary.failed,
      'x-payout-paid-total': report.summary.paidTotal,
      'cache-control': 'private, no-store',
    });
    return report.csv;
  }

  @Post('batches/:id/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve or reject a batch (a second person)' })
  approve(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveBatchDto,
  ) {
    return this.payouts.decide(user.sub, id, dto);
  }

  @Post('batches/:id/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Re-queue the failed items of a finished batch' })
  retry(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.retryFailed(user.sub, id);
  }

  @Post('batches/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Stop a batch. Money already paid stays paid.' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.cancel(user.sub, id);
  }

  private ctx(user: AuthUser, key?: string) {
    return {
      userId: user.sub,
      tier: user.tier,
      // P04 §Security: a batch requires step-up. Checked once, here, because
      // the batch is what the human authorised — see `PayoutsService`.
      hasStepUp: user.stepUp === true,
      idempotencyKey: requireKey(key),
    };
  }
}

/**
 * Drives the payout worker on demand.
 *
 * Same reason as the rail, scheduler, auto-pay, voucher and remittance
 * internals: a verification script must not have to wait out a tick. It takes
 * no clock and no batch id — a caller who could name a batch could run somebody
 * else's payroll early.
 */
@ApiTags('internal')
@Controller('internal/payouts')
export class PayoutsInternalController {
  constructor(private readonly payouts: PayoutsService) {}

  @Public()
  @SkipThrottle()
  @Post('run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run queued payout batches (internal)' })
  run(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.payouts.runDue();
  }
}