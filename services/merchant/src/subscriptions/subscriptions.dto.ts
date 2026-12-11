import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PLAN_INTERVALS } from '../db/schema.js';

/*
 * Request shapes for subscriptions. Types and lengths only — the rules with
 * reasons (a period of at most a year, a price at least the minimum charge, a
 * plan whose price is fixed once someone subscribed, a retry schedule that goes
 * up) are in `subscriptions.service.ts` and `billing.ts`, which name the field
 * and the rule.
 */

export class PlanDto {
  @ApiPropertyOptional({ example: 'Pro', maxLength: 80 }) @IsOptional() @IsString() @MaxLength(80) name?: string;
  @ApiPropertyOptional({ maxLength: 500, nullable: true }) @IsOptional() @IsString() @MaxLength(500) description?: string | null;
  @ApiPropertyOptional({ example: 'USD', description: "Defaults to the business's currency" }) @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional({ example: '9.99', description: 'One period, in major units' }) @IsOptional() @IsString() amount?: string;
  @ApiPropertyOptional({ enum: PLAN_INTERVALS }) @IsOptional() @IsIn(PLAN_INTERVALS) interval?: string;
  @ApiPropertyOptional({ example: 1, description: 'Periods per bill: day 1–365, week 1–52, month 1–12, year 1' }) @IsOptional() @IsInt() intervalCount?: number;
  @ApiPropertyOptional({ example: 14, description: 'Free days before the first charge, 0–365' }) @IsOptional() @IsInt() trialDays?: number;
  @ApiPropertyOptional({ enum: ['prorate', 'none'], description: 'How a switch into this plan is billed' }) @IsOptional() @IsIn(['prorate', 'none']) proration?: string;
  @ApiPropertyOptional({ description: 'false archives it: nobody new can subscribe' }) @IsOptional() @IsBoolean() active?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsObject() metadata?: Record<string, string>;
}

export class SubscriptionCustomerDto {
  @ApiPropertyOptional({ example: 'ayesha@example.com' }) email?: string;
  @ApiPropertyOptional({ example: 'Ayesha Khan' }) name?: string;
  @ApiPropertyOptional({ example: '@ayesha', description: 'A FinFusion user by @tag' }) tag?: string;
}

export class CreateSubscriptionDto {
  @ApiProperty() @IsUUID() planId!: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() customerId?: string;
  @ApiPropertyOptional({ type: SubscriptionCustomerDto }) @IsOptional() @IsObject() customer?: SubscriptionCustomerDto;
  @ApiPropertyOptional({ example: 1, description: '1–1000; each period costs the price times this' }) @IsOptional() @IsInt() quantity?: number;
  @ApiPropertyOptional({ description: "Override the plan's trial for this customer, 0–365 days" }) @IsOptional() @IsInt() trialDays?: number;
  @ApiPropertyOptional({ description: 'A method the customer already saved with you: the subscription starts at once' })
  @IsOptional()
  @IsUUID()
  mandateId?: string;
  @ApiPropertyOptional({ maxLength: 200 }) @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() metadata?: Record<string, string>;
}

export class ChangeSubscriptionDto {
  @ApiPropertyOptional({ description: 'The plan to move to (same currency)' }) @IsOptional() @IsUUID() planId?: string;
  @ApiPropertyOptional({ example: 2 }) @IsOptional() @IsInt() quantity?: number;
  @ApiPropertyOptional({ enum: ['now', 'period_end'], description: "Defaults to the new plan's proration rule" })
  @IsOptional()
  @IsIn(['now', 'period_end'])
  effective?: string;
}

export class CancelSubscriptionDto {
  @ApiPropertyOptional({ description: 'End when the paid period does, instead of now' }) @IsOptional() @IsBoolean() atPeriodEnd?: boolean;
  @ApiPropertyOptional({ maxLength: 300 }) @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class SubscriptionSettingsDto {
  @ApiProperty({ example: [1, 3, 5, 7], description: 'Days after the first failure to retry: 1–6 of them, each 1–30, going up' })
  @IsArray()
  @IsInt({ each: true })
  retryDays!: number[];
}

export class TestAdvanceDto {
  @ApiPropertyOptional({ enum: ['succeed', 'decline'], description: 'How the charge it makes ends' }) @IsOptional() @IsIn(['succeed', 'decline']) outcome?: string;
}

/** Starting a trial on the hosted page, or a new method for a running subscription. */
export class SubscriptionMethodDto {
  @ApiProperty({ enum: ['wallet', 'card'] }) @IsIn(['wallet', 'card']) method!: string;
  @ApiPropertyOptional({ description: 'Your FinFusion card, for method card' }) @IsOptional() @IsUUID() cardId?: string;
  @ApiPropertyOptional({ enum: ['succeed', 'decline'], description: 'Test mode only' }) @IsOptional() @IsIn(['succeed', 'decline']) outcome?: string;
}

export class CancelMineDto {
  @ApiPropertyOptional({ maxLength: 300 }) @IsOptional() @IsString() @MaxLength(300) reason?: string;
}
