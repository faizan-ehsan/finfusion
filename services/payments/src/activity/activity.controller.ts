import {
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  StreamableFile,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, type AuthUser } from '@finfusion/platform';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { ActivityService } from './activity.service.js';
import { ReceiptsService } from '../receipts/receipts.service.js';
import { parseLimit } from '../common/pagination.js';

/**
 * The slice of Express's `Response` this controller touches.
 *
 * Declared locally rather than importing `express` types: the service does not
 * depend on Express directly (Nest owns that), and adding `@types/express` to
 * get two method signatures would put a framework's type surface into a file
 * that needs exactly this much of it.
 */
interface HttpResponse {
  set(headers: Record<string, string>): unknown;
  status(code: number): unknown;
}

@ApiTags('activity')
@ApiBearerAuth()
@Controller('activity')
export class ActivityController {
  constructor(
    private readonly activity: ActivityService,
    private readonly receipts: ReceiptsService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Everything that happened to my money, newest first' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  list(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.activity.list(user.sub, parseLimit(limit), cursor);
  }

  /**
   * Declared **before** `:id`, or Nest reads "export" as an activity id and the
   * route 404s — the same collision `/payments/recents` hit in P3.4.
   */
  @Get('export')
  @ApiOperation({ summary: 'My history as CSV' })
  @ApiQuery({ name: 'limit', required: false, description: 'Rows, up to 5000' })
  async export(
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) res: HttpResponse,
    @Query('limit') limit?: string,
  ) {
    const { csv, rows, truncated } = await this.activity.exportCsv(
      user.sub,
      limit ? Number(limit) : undefined,
    );
    const stamp = new Date().toISOString().slice(0, 10);
    res.set({
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="finfusion-activity-${stamp}.csv"`,
      // So the UI can say "showing your most recent 5000" rather than handing
      // over a silently truncated file.
      'x-export-rows': String(rows),
      'x-export-truncated': String(truncated),
      'cache-control': 'no-store',
    });
    return new StreamableFile(Buffer.from(csv, 'utf8'));
  }

  /** Also before `:id`, for the same reason `export` is. */
  @Get('statement')
  @ApiOperation({ summary: 'My history as a PDF statement' })
  @ApiQuery({ name: 'limit', required: false, description: 'Rows, up to 1000' })
  async statement(
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) res: HttpResponse,
    @Query('limit') limit?: string,
  ) {
    const { pdf, rows, truncated } = await this.activity.exportPdf(
      user.sub,
      limit ? Number(limit) : undefined,
    );
    const stamp = new Date().toISOString().slice(0, 10);
    res.set({
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="finfusion-statement-${stamp}.pdf"`,
      'x-export-rows': String(rows),
      'x-export-truncated': String(truncated),
      'cache-control': 'no-store',
    });
    return new StreamableFile(pdf);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One movement, visible only to a party to it' })
  one(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.activity.one(user.sub, id);
  }

  /**
   * The receipt PDF.
   *
   * Three honest outcomes rather than one:
   *
   * - `200` with the file when it exists.
   * - `202` with `{ status: 'pending' }` while it is being made. Generation is
   *   asynchronous by design (M03 §13), so this is a normal state and not an
   *   error — returning 404 would tell the client to stop asking.
   * - `409` when generation failed for good. A client that keeps polling a
   *   permanently failed receipt would poll forever.
   */
  @Get(':id/receipt')
  @ApiOperation({ summary: 'Download the receipt PDF' })
  async receipt(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: HttpResponse,
  ) {
    const result = await this.receipts.fetch(user.sub, id);

    if ('body' in result) {
      res.set({
        'content-type': 'application/pdf',
        // `inline` so a browser previews it; the filename still drives Save As.
        'content-disposition': `inline; filename="${result.filename}"`,
        'content-length': String(result.bytes),
        // The digest travels with the file so a client can verify the bytes it
        // got are the bytes that were signed off.
        'x-receipt-sha256': result.sha256,
        // A receipt for a settled movement never changes, so it caches hard;
        // `private` because it is one person's financial record.
        'cache-control': 'private, max-age=31536000, immutable',
      });
      return new StreamableFile(result.body);
    }

    if (result.status === 'failed') {
      // Thrown rather than hand-rolled, so it goes out in doc 12 §3's uniform
      // error envelope with a traceId — a client cannot be expected to parse
      // one error shape here and another everywhere else.
      throw new DomainError(
        ErrorCode.CONFLICT,
        'The receipt could not be produced. Support can regenerate it.',
        [{ issue: 'receipt_failed' }],
      );
    }

    // 202 is doc 12 §3's "accepted (async/under-review)" and a *success*
    // response, so it carries a normal body rather than an error envelope.
    res.status(202);
    return { status: 'pending', message: 'Your receipt is being prepared.' };
  }
}

/**
 * Internal trigger so tests and verification scripts do not wait out a tick.
 *
 * Same shape as the scheduler's: `@Public()` bypasses the JWT guard, and the
 * shared internal key is what actually authorises it. It is deliberately absent
 * from the gateway route table, so it is unreachable from the public edge
 * whatever key a caller presents.
 */
@ApiTags('internal')
@Controller('internal/receipts')
export class ReceiptsInternalController {
  constructor(private readonly receipts: ReceiptsService) {}

  @Public()
  @SkipThrottle()
  @Post('run')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  @ApiOperation({ summary: 'Generate every queued receipt now (internal)' })
  async run(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.receipts.generateDue();
  }
}
