import { IsIn, IsString, MaxLength, MinLength } from 'class-validator';

export class StartCaseDto {
  @IsIn(['tier1', 'tier2', 'business'])
  targetTier!: 'tier1' | 'tier2' | 'business';

  @IsIn(['personal', 'business'])
  type!: 'personal' | 'business';
}

export class AddDocumentDto {
  @IsString()
  @MaxLength(48)
  docType!: string;

  /** Reference/key of the uploaded file (from the presigned upload flow). */
  @IsString()
  @MinLength(3)
  @MaxLength(256)
  storageKey!: string;
}

export class LivenessDto {
  @IsString()
  @MinLength(3)
  @MaxLength(256)
  selfieKey!: string;
}

export class DecisionDto {
  @IsIn(['approve', 'reject', 'more_info'])
  decision!: 'approve' | 'reject' | 'more_info';

  @IsString()
  @MaxLength(500)
  reason!: string;
}
