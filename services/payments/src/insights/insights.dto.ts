import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

/** MAJOR units as a decimal string — never a JSON number (ADR-006). */
const MONEY = /^\d+(\.\d{1,8})?$/;

/** A category slug: lowercase, hyphenless, as seeded. */
const SLUG = /^[a-z][a-z0-9_]{1,31}$/;

export class RecategorizeDto {
  @ApiProperty({ example: 'groceries', description: 'A `categories.slug`' })
  @IsString()
  @Matches(SLUG, { message: 'category must be a category slug' })
  category!: string;
}

export class BudgetDto {
  @ApiProperty({ example: 'bills' })
  @IsString()
  @Matches(SLUG, { message: 'category must be a category slug' })
  category!: string;

  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset!: string;

  @ApiProperty({ example: '250.00', description: 'The monthly cap, in major units' })
  @Matches(MONEY, { message: 'amount must be a positive decimal string' })
  amount!: string;

  /**
   * Present, single-valued, and validated anyway.
   *
   * Only `monthly` exists — a budget is a habit, and weekly or annual variants
   * bring a rollover question nobody has answered here. The field exists so
   * adding one later is a value rather than a migration, and validating it now
   * means a client that guesses `weekly` gets a 400 rather than a budget that
   * silently behaves monthly.
   */
  @ApiPropertyOptional({ enum: ['monthly'], default: 'monthly' })
  @IsOptional()
  @IsIn(['monthly'])
  period?: 'monthly';
}

export class SpendQueryDto {
  @ApiPropertyOptional({ example: '2026-01-01', description: 'Inclusive. Defaults to this month.' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiPropertyOptional({ example: '2026-02-01', description: 'Exclusive. Defaults to now.' })
  @IsOptional()
  @IsISO8601()
  to?: string;
}

export class CashflowQueryDto {
  /**
   * How many months to return, counting back from this one.
   *
   * Capped at 24. The query is one indexed aggregate, so the cost is not the
   * database — it is that a chart with sixty bars communicates nothing, and an
   * unbounded parameter is an invitation to find out.
   */
  @ApiPropertyOptional({ example: 6, default: 6, minimum: 1, maximum: 24 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(24)
  months?: number;
}
