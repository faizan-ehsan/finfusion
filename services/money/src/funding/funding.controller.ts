import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { Public, SkipThrottle } from '@finfusion/platform';
import { FundingService } from './funding.service.js';

export class DemoFundDto {
  @IsUUID()
  userId!: string;
}

/**
 * INTERNAL service-to-service endpoint (called by identity-kyc on approval).
 * Secured by the shared INTERNAL_API_KEY — not exposed through the gateway.
 */
@ApiTags('internal')
@Controller('internal/funding')
export class FundingController {
  constructor(private readonly funding: FundingService) {}

  // `@SkipThrottle()` for the reason the sibling internal routes carry it: the
  // caller is identity-kyc, not a person, and the internal key below is the
  // control. Missed here; found by P4.8's sweep after the same omission on the
  // notification service produced a live failure.
  @Public()
  @SkipThrottle()
  @Post('demo')
  @HttpCode(200)
  @ApiOperation({ summary: 'Grant sandbox demo balances to a user (idempotent)' })
  async demo(@Body() dto: DemoFundDto, @Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.funding.fund(dto.userId);
  }
}
