import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { KEY_MODES } from '../db/schema.js';

/*
 * Request shapes for the webhook routes. Types and lengths only; the rules with
 * reasons (https in live mode, no private addresses, known event types) are in
 * `policy.ts`, which names the rule that failed.
 */

export class CreateWebhookEndpointDto {
  @ApiProperty({ example: 'https://shop.example/webhooks/finfusion' })
  @IsString()
  @MaxLength(2048)
  url!: string;

  @ApiProperty({ example: ['payment.succeeded', 'refund.succeeded'], description: 'Event types, or ["*"] for every type' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(64)
  @IsString({ each: true })
  events!: string[];

  @ApiProperty({ enum: KEY_MODES, description: 'A live endpoint needs a verified business and a step-up' })
  @IsIn(KEY_MODES)
  mode!: (typeof KEY_MODES)[number];

  @ApiPropertyOptional({ maxLength: 200 }) @IsOptional() @IsString() @MaxLength(200) description?: string;
}

export class UpdateWebhookEndpointDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2048) url?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(64)
  @IsString({ each: true })
  events?: string[];

  @ApiPropertyOptional({ nullable: true, maxLength: 200 }) @IsOptional() @IsString() @MaxLength(200) description?: string | null;

  @ApiPropertyOptional({ description: 'false pauses deliveries and cancels any waiting to be retried' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class RotateWebhookSecretDto {
  @ApiPropertyOptional({ minimum: 0, maximum: 72, description: 'Hours the old secret keeps signing. 0 if it leaked.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(72)
  graceHours?: number;
}

export class RedriveWebhookDto {
  @ApiPropertyOptional({ description: 'Only dead deliveries created at or after this time' })
  @IsOptional()
  @IsISO8601()
  since?: string;
}
