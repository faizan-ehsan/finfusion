import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { uid } from '../common/query.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { AgentsService } from '../agents/agents.service.js';
import { LoansService } from './loans.service.js';

const IDEMPOTENCY = { name: 'Idempotency-Key', required: true, description: 'Doc 12 §2: required on every money-moving POST' };

export class LoanApplyDto {
  @ApiProperty({ example: '5000.00', description: 'PKR, from Rs 1,000 up to your limit' }) @IsString() @MaxLength(20) amount!: string;
  @ApiProperty({ description: 'The borrower accepts the terms: 5% flat, two installments, Rs 100 late fee, default 30 days after the due date' })
  @IsBoolean()
  acceptTerms!: boolean;
}

export class LoanRepayDto {
  @ApiPropertyOptional({ enum: ['installment', 'full'], description: 'The next installment (default), or everything left' })
  @IsOptional()
  @IsIn(['installment', 'full'])
  mode?: 'installment' | 'full';
}

export class LoanWriteOffDto {
  @ApiProperty({ description: 'Why — recorded in the audit log' }) @IsString() @MaxLength(300) note!: string;
}

/** The nano-loan (web #61–62, mobile #47–48). */
@ApiTags('loans')
@ApiBearerAuth()
@Controller('loans')
export class LoansController {
  constructor(
    private readonly loans: LoansService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get('eligibility')
  @ApiOperation({ summary: 'Your credit score v0 with every factor, your limit, and the offer (ADR-018)' })
  eligibility(@CurrentUser() user: AuthUser | undefined) {
    return this.loans.eligibility(uid(user));
  }

  @Get()
  @ApiOperation({ summary: 'Your loans, newest first' })
  list(@CurrentUser() user: AuthUser | undefined) {
    return this.loans.list(uid(user));
  }

  @Post()
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Take a loan (S39). 403 when ineligible, with the factors' })
  apply(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: LoanApplyDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'loans.apply' }, idem, dto, () => this.loans.apply(userId, { ...dto }), { required: true });
  }

  @Get(':id')
  @ApiOperation({ summary: 'One loan: the schedule, what is owed, the repayments' })
  one(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.loans.one(uid(user), id);
  }

  @Post(':id/repay')
  @HttpCode(200)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Repay the next installment or the whole loan (S40; S42 after a default)' })
  repay(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') idem: string | undefined,
    @Body() dto: LoanRepayDto,
  ) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'loans.repay' }, idem, { ...dto, id }, () => this.loans.repay(userId, id, dto.mode), { required: true });
  }
}

/** Loan oversight (admin #53): the portfolio, defaults, the score's rules, early write-offs. */
@ApiTags('admin-loans')
@ApiBearerAuth()
@Controller('admin/loans')
export class AdminLoansController {
  constructor(
    private readonly loans: LoansService,
    private readonly agents: AgentsService,
  ) {}

  private async reviewer(user: AuthUser | undefined): Promise<string> {
    const id = uid(user);
    await this.agents.assertReviewer(id, null);
    return id;
  }

  @Get()
  @ApiQuery({ name: 'status', required: false, enum: ['pending', 'active', 'overdue', 'repaid', 'defaulted', 'recovered', 'failed'] })
  @ApiOperation({ summary: 'The portfolio: counts, lent, owed, written off, the pool, and the receivable reconciled against the ledger' })
  async portfolio(@CurrentUser() user: AuthUser | undefined, @Query('status') status?: string) {
    await this.reviewer(user);
    return this.loans.portfolio({ status });
  }

  @Get('score-config')
  @ApiOperation({ summary: "Credit score v0's rules and bands (ADR-018) — read-only: a weight is a money rule" })
  async scoreConfig(@CurrentUser() user: AuthUser | undefined) {
    await this.reviewer(user);
    return this.loans.scoreConfig();
  }

  @Get(':id')
  @ApiOperation({ summary: 'One loan, with its borrower' })
  async one(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    await this.reviewer(user);
    return this.loans.adminOne(id);
  }

  @Post(':id/write-off')
  @HttpCode(200)
  @ApiOperation({ summary: 'Ask to write off an overdue loan before its default date, with a note — a second reviewer approves (admin #53)' })
  async writeOff(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LoanWriteOffDto) {
    return this.loans.adminRequestWriteOff(await this.reviewer(user), id, dto.note);
  }

  @Post(':id/write-off/approve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve a write-off another reviewer asked for: the principal is written off (S41)' })
  async approveWriteOff(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.loans.adminApproveWriteOff(await this.reviewer(user), id);
  }

  @Post(':id/write-off/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Withdraw a write-off request; nothing was posted' })
  async cancelWriteOff(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.loans.adminCancelWriteOff(await this.reviewer(user), id);
  }
}
