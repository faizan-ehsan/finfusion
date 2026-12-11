import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import { API_PERMISSIONS } from './api-permissions.js';
import { KEY_MODES } from '../db/schema.js';

export class CreateApiKeyDto {
  @ApiProperty({ example: 'Shop backend' })
  @IsString()
  @Length(1, 60)
  name!: string;

  @ApiProperty({ enum: KEY_MODES, description: 'A live key exists only after business verification, and needs a step-up.' })
  @IsIn(KEY_MODES)
  mode!: (typeof KEY_MODES)[number];

  @ApiProperty({ enum: API_PERMISSIONS, isArray: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(API_PERMISSIONS, { each: true })
  permissions!: Array<(typeof API_PERMISSIONS)[number]>;

  @ApiPropertyOptional({ example: ['203.0.113.10', '198.51.100.0/24'], description: 'Empty allows every address.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  ipAllowlist?: string[];
}

export class UpdateApiKeyDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 60)
  name?: string;

  @ApiPropertyOptional({ enum: API_PERMISSIONS, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayUnique()
  @IsIn(API_PERMISSIONS, { each: true })
  permissions?: Array<(typeof API_PERMISSIONS)[number]>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  ipAllowlist?: string[];
}

export class RotateApiKeyDto {
  /**
   * How long the old secret keeps working, so the new one can be deployed
   * without a window where neither works. 0 retires the old key at once — the
   * right answer when the secret has leaked.
   */
  @ApiPropertyOptional({ minimum: 0, maximum: 72, default: 24 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(72)
  graceHours?: number;

  @ApiPropertyOptional({ description: 'Set when the old secret may be compromised; implies graceHours = 0.' })
  @IsOptional()
  @IsBoolean()
  compromised?: boolean;
}
