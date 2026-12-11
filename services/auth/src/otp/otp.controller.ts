import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '@finfusion/platform';
import { OtpService } from './otp.service.js';
import { OtpRequestDto, OtpVerifyDto } from '../identity/identity.dto.js';

@ApiTags('otp')
@Controller('otp')
export class OtpController {
  constructor(private readonly otp: OtpService) {}

  @Public()
  @Post('request')
  @HttpCode(202)
  @ApiOperation({ summary: 'Request a one-time passcode to an email/phone' })
  async request(@Body() dto: OtpRequestDto): Promise<{ status: string }> {
    await this.otp.issue({
      destination: dto.destination.trim().toLowerCase(),
      channel: dto.channel,
      purpose: dto.purpose,
    });
    return { status: 'sent' };
  }

  @Public()
  @Post('verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify a one-time passcode' })
  async verify(@Body() dto: OtpVerifyDto): Promise<{ verified: boolean }> {
    const result = await this.otp.verify({
      destination: dto.destination.trim().toLowerCase(),
      purpose: dto.purpose,
      code: dto.code,
    });
    if (dto.purpose === 'signup_verify' && result.userId) {
      await this.otp.markVerified(result.userId, result.channel);
    }
    return { verified: true };
  }
}
