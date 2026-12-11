import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { MANUAL_PAYMENT_METHODS } from '../db/schema.js';

/*
 * Request shapes for invoicing. Types and lengths only — the rules with reasons
 * (a quantity with at most three decimals, a tax rate from 0 to 100, a due date
 * in the future, a part-payment only where the business allows it) are in
 * `money.ts` and `invoices.service.ts`, which name the field and the rule.
 */

export class InvoiceLineDto {
  @ApiProperty({ example: 'Logo design — 3 concepts' }) description!: string;
  @ApiPropertyOptional({ example: '1.5', description: 'Up to 3 decimals; defaults to 1' }) quantity?: string;
  @ApiProperty({ example: '120.00', description: 'Major units, before tax' }) unitAmount!: string;
  @ApiPropertyOptional({ example: '17', description: 'Percent, up to 2 decimals; defaults to 0' }) taxRate?: string;
}

export class InvoiceCustomerDto {
  @ApiPropertyOptional({ example: 'ayesha@example.com', description: 'Found, or created, by email' }) email?: string;
  @ApiPropertyOptional({ example: 'Ayesha Khan' }) name?: string;
  @ApiPropertyOptional({ example: '@ayesha', description: 'A FinFusion customer by @tag — told in the app' }) tag?: string;
}

export class CreateInvoiceDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() customerId?: string;
  @ApiPropertyOptional({ type: InvoiceCustomerDto }) @IsOptional() @IsObject() customer?: InvoiceCustomerDto;
  @ApiPropertyOptional({ description: 'Prefill from a template; anything given here wins' }) @IsOptional() @IsUUID() templateId?: string;
  @ApiPropertyOptional({ example: 'USD' }) @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional({ type: [InvoiceLineDto] }) @IsOptional() @IsArray() items?: InvoiceLineDto[];
  @ApiPropertyOptional({ example: '2026-11-30', description: 'A calendar date; or give dueInDays' }) @IsOptional() @IsString() dueDate?: string;
  @ApiPropertyOptional({ example: 14, description: 'Days from now, on the sandbox clock' }) @IsOptional() @IsInt() dueInDays?: number;
  @ApiPropertyOptional({ maxLength: 2000 }) @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @ApiPropertyOptional({ maxLength: 500 }) @IsOptional() @IsString() @MaxLength(500) footer?: string;
  @ApiPropertyOptional({ example: 'GST' }) @IsOptional() @IsString() @MaxLength(30) taxLabel?: string;
  @ApiPropertyOptional({ example: 'NTN 1234567-8' }) @IsOptional() @IsString() @MaxLength(40) merchantTaxId?: string;
  @ApiPropertyOptional({ description: 'Let the customer pay part of it at a time' }) @IsOptional() @IsBoolean() allowPartial?: boolean;
  @ApiPropertyOptional({ description: 'Remind 3 days before, on, 3 and 7 days after the due date' }) @IsOptional() @IsBoolean() autoReminders?: boolean;
  @ApiPropertyOptional({ description: 'Send at once instead of saving a draft' }) @IsOptional() @IsBoolean() send?: boolean;
}

export class UpdateInvoiceDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() customerId?: string;
  @ApiPropertyOptional({ type: InvoiceCustomerDto }) @IsOptional() @IsObject() customer?: InvoiceCustomerDto;
  @ApiPropertyOptional() @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional({ type: [InvoiceLineDto] }) @IsOptional() @IsArray() items?: InvoiceLineDto[];
  @ApiPropertyOptional() @IsOptional() @IsString() dueDate?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() dueInDays?: number;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(2000) notes?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(500) footer?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(30) taxLabel?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(40) merchantTaxId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() allowPartial?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoReminders?: boolean;
}

export class VoidInvoiceDto {
  @ApiPropertyOptional({ maxLength: 300 }) @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class ManualInvoicePaymentDto {
  @ApiProperty({ example: '50.00' }) @IsString() amount!: string;
  @ApiPropertyOptional({ enum: MANUAL_PAYMENT_METHODS }) @IsOptional() @IsIn(MANUAL_PAYMENT_METHODS) method?: string;
  @ApiPropertyOptional({ example: 'HBL transfer 88213' }) @IsOptional() @IsString() @MaxLength(100) reference?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) note?: string;
  @ApiPropertyOptional({ description: 'When it was received; defaults to now' }) @IsOptional() @IsString() paidAt?: string;
}

export class InvoiceTemplateDto {
  @ApiPropertyOptional({ example: 'Monthly retainer' }) @IsOptional() @IsString() @MaxLength(80) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() asset?: string;
  @ApiPropertyOptional({ type: [InvoiceLineDto] }) @IsOptional() @IsArray() items?: InvoiceLineDto[];
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(2000) notes?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(500) footer?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(30) taxLabel?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsString() @MaxLength(40) merchantTaxId?: string | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsInt() dueInDays?: number | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() allowPartial?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoReminders?: boolean;
}

export class PayInvoiceDto {
  @ApiPropertyOptional({ example: '40.00', description: 'Part of what is owed, where the business allows it; omit to pay it all' })
  @IsOptional()
  @IsString()
  amount?: string;
}

