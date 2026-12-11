import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsString,
  Length,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { INVITABLE_ROLES } from '../access/rbac.js';

export class InviteDto {
  @ApiProperty({ example: '@bilal', description: 'A FinFusion @tag, email or phone' })
  @IsString()
  @Length(3, 120)
  handle!: string;

  @ApiProperty({ enum: INVITABLE_ROLES })
  @IsIn(INVITABLE_ROLES)
  role!: (typeof INVITABLE_ROLES)[number];
}

export class ChangeRoleDto {
  @ApiProperty({ enum: INVITABLE_ROLES })
  @IsIn(INVITABLE_ROLES)
  role!: (typeof INVITABLE_ROLES)[number];
}

export class PrefChangeDto {
  @ApiProperty({ example: 'payment.succeeded' })
  @IsString()
  @Length(3, 64)
  key!: string;

  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;
}

export class SetPrefsDto {
  @ApiProperty({ type: [PrefChangeDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PrefChangeDto)
  prefs!: PrefChangeDto[];
}
