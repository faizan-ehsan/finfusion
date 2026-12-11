import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { Public, SkipThrottle } from '@finfusion/platform';
import { LedgerService } from './ledger.service.js';
import { InvariantService } from './invariant.service.js';
import { parseAccountCode } from './coa.js';

export class PostingDto {
  /** Full account code, e.g. LIABILITY:USER:<uuid>:USD:AVAILABLE */
  @IsString() @Length(3, 200) account!: string;

  @IsIn(['DR', 'CR']) direction!: 'DR' | 'CR';

  /** Positive integer in MINOR units, as a string (never a JS number — ADR-006). */
  @Matches(/^\d+$/, { message: 'amountMinor must be a positive integer string in minor units' })
  amountMinor!: string;
}

export class PostEntryDto {
  @IsString() @Length(2, 64) type!: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;

  @IsArray()
  @ArrayMinSize(2)
  @ValidateNested({ each: true })
  @Type(() => PostingDto)
  postings!: PostingDto[];
}

/**
 * INTERNAL posting endpoint (M02 §8).
 *
 * Deliberately NOT reachable with a user bearer token and NOT routed through
 * the public gateway prefix — an endpoint that can mint arbitrary journal
 * entries is a money printer. It exists so sibling services (and operational
 * tooling) can post through the same validated path every domain service uses,
 * rather than reaching into the database.
 *
 * `Idempotency-Key` is mandatory: without it a network retry would double-post.
 */
@ApiTags('internal')
@Controller('internal/ledger')
export class LedgerInternalController {
  constructor(
    private readonly ledger: LedgerService,
    private readonly invariant: InvariantService,
  ) {}

  /**
   * Runs the global-balance invariant *now* and returns the fresh result.
   *
   * `GET /ledger/invariant` returns the last scheduled run, which can be up to
   * a minute old — fine for a dashboard, useless for asserting that the ledger
   * balances *after* a specific set of postings. Verification scripts and
   * operators need an answer about the present, not about a minute ago.
   */
  @Public()
  @SkipThrottle()
  @Post('invariant/run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run the balance invariant now and return the result (internal)' })
  async runInvariant(@Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    await this.invariant.run();
    return this.invariant.lastResult;
  }

  /**
   * The balance of one account, for a sibling service.
   *
   * Added for M04 savings: a pocket's balance lives in
   * `LIABILITY:USER:<id>:<asset>:SAVINGS:<pocketId>` and nowhere else, on
   * purpose — a copy in the payments database would be a second answer to "how
   * much is in this pocket?" and the two would disagree the first time a
   * posting succeeded and an UPDATE did not.
   *
   * The code is a **query parameter**, not a path segment: account codes are
   * colon-separated and putting one in a path means every caller has to encode
   * it correctly and every proxy has to leave it alone.
   *
   * Read-only, and it returns a number the caller already has the right to see:
   * payments computes what it may ask about from its own records. The public
   * `GET /ledger/accounts/:code/balance` is unchanged and still bearer-scoped.
   */
  @Public()
  @SkipThrottle()
  @Get('balance')
  @ApiOperation({ summary: 'Signed balance of one account, CR-positive (internal)' })
  @ApiQuery({ name: 'account', example: 'LIABILITY:USER:<uuid>:USD:SAVINGS:<uuid>' })
  async balance(@Query('account') account?: string, @Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    if (!account) throw new BadRequestException('account query parameter is required');

    const bal = await this.ledger.accountBalance(account);
    return { account, balanceMinor: bal.toString() };
  }

  /**
   * A statement of one account (M07, P7.4): opening balance, the period's
   * postings, closing balance. Internal, like `balance`: the engagement service
   * asks only about the signed-in person's own wallet account.
   */
  @Public()
  @SkipThrottle()
  @Get('statement')
  @ApiOperation({ summary: 'Opening balance, postings in [from, to), closing balance — one account (internal)' })
  @ApiQuery({ name: 'account', example: 'LIABILITY:USER:<uuid>:PKR:AVAILABLE' })
  @ApiQuery({ name: 'from', example: '2026-10-01T00:00:00Z' })
  @ApiQuery({ name: 'to', example: '2026-11-01T00:00:00Z' })
  async statement(
    @Query('account') account?: string,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
    @Headers('x-internal-key') key?: string,
  ) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    if (!account) throw new BadRequestException('account query parameter is required');
    const from = new Date(fromRaw ?? '');
    const to = new Date(toRaw ?? '');
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
      throw new BadRequestException('from and to must be dates, with to after from');
    }
    return this.ledger.statement(account, from, to);
  }

  /** A person's whole wallet in one asset: movements by type, and every sub-account's balance (internal, P7.4). */
  @Public()
  @SkipThrottle()
  @Get('wallet-summary')
  @ApiOperation({ summary: "One person's wallet in one asset: totals by entry type in [from, to), sub-account balances at to (internal)" })
  @ApiQuery({ name: 'prefix', example: 'LIABILITY:USER:<uuid>:PKR:' })
  async walletSummary(
    @Query('prefix') prefix?: string,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
    @Headers('x-internal-key') key?: string,
  ) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    // Exactly one person's one wallet: a LIKE pattern any wider would read other people's money.
    if (!prefix || !/^LIABILITY:USER:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[A-Z0-9]{2,10}:$/i.test(prefix)) {
      throw new BadRequestException('prefix must be LIABILITY:USER:<uuid>:<ASSET>:');
    }
    const from = new Date(fromRaw ?? '');
    const to = new Date(toRaw ?? '');
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
      throw new BadRequestException('from and to must be dates, with to after from');
    }
    return this.ledger.walletSummary(prefix, from, to);
  }

  /** Whose wallets moved in a window — for the monthly statement run (internal, M07 audit). */
  @Public()
  @SkipThrottle()
  @Get('active-wallets')
  @ApiOperation({ summary: 'Wallets (user, asset) with a posting in [from, to), keyset on the account code (internal)' })
  @ApiQuery({ name: 'from', example: '2026-10-01T00:00:00Z' })
  @ApiQuery({ name: 'to', example: '2026-11-01T00:00:00Z' })
  @ApiQuery({ name: 'after', required: false, description: 'The previous page\'s nextCursor' })
  @ApiQuery({ name: 'limit', required: false, description: '1–200, default 50' })
  async activeWallets(
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
    @Query('after') after?: string,
    @Query('limit') limitRaw?: string,
    @Headers('x-internal-key') key?: string,
  ) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    const from = new Date(fromRaw ?? '');
    const to = new Date(toRaw ?? '');
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
      throw new BadRequestException('from and to must be dates, with to after from');
    }
    if (after !== undefined && !/^LIABILITY:USER:[0-9a-f-]{36}:[A-Z0-9]{2,10}:AVAILABLE$/i.test(after)) {
      throw new BadRequestException('after must be a nextCursor from this route');
    }
    const limit = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BadRequestException('limit must be 1–200');
    return this.ledger.activeWallets(from, to, after ?? null, limit);
  }

  /*
   * `@SkipThrottle()` matters more here than on any other route in the platform.
   *
   * This is where **every** posting lands — a P2P send, a bill, a round-up, each
   * item of a ten-thousand-row payroll run. `@Public()` without it meant the
   * rate limiter treated the busiest internal path in the system like an
   * anonymous endpoint, so a payout batch, or simply a busy minute, would start
   * getting 429s: money movement rate-limited by the mechanism meant to stop
   * strangers guessing passwords.
   *
   * Found in P4.8's audit after the same omission on the notification service's
   * send route produced a live failure — 429s there failed whole outbox rows,
   * the rows retried, and the retries starved every new event behind them.
   *
   * The internal key on the next line is the real control, and the sibling
   * routes above already skip. This one was simply missed.
   */
  @Public()
  @SkipThrottle()
  @Post('entries')
  @HttpCode(201)
  @ApiOperation({ summary: 'Post a balanced journal entry (internal, idempotent)' })
  async postEntry(
    @Body() dto: PostEntryDto,
    @Headers('x-internal-key') key?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    if (!idempotencyKey || idempotencyKey.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }

    // Parse account codes here so a malformed code is a 400 from this endpoint
    // rather than an opaque failure deeper in the posting path.
    const postings = dto.postings.map((p) => {
      let account;
      try {
        account = parseAccountCode(p.account);
      } catch (e) {
        throw new BadRequestException(`Invalid account code "${p.account}": ${(e as Error).message}`);
      }
      const amountMinor = BigInt(p.amountMinor);
      if (amountMinor <= 0n) {
        throw new BadRequestException(`Posting amount must be > 0 (got ${p.amountMinor})`);
      }
      return { account, direction: p.direction, amountMinor };
    });

    const result = await this.ledger.postEntry({
      type: dto.type,
      idempotencyKey,
      metadata: dto.metadata,
      postings,
    });
    return { ...result, entry: await this.ledger.getEntry(result.entryId) };
  }
}
