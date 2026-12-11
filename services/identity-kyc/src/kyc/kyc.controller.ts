import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, CurrentUser, type AuthUser } from '@finfusion/platform';
import { KycService } from './kyc.service.js';
import { StartCaseDto, AddDocumentDto, LivenessDto } from './kyc.dto.js';
import { TIER_LIMITS } from './tier.js';
import { wholeList } from '@finfusion/dto';

@ApiTags('kyc')
@ApiBearerAuth()
@Controller('kyc')
export class KycController {
  constructor(private readonly kyc: KycService) {}

  @Public()
  @Get('tiers')
  @ApiOperation({ summary: 'List KYC tiers and the limits they unlock' })
  tiers() {
    return wholeList(Object.values(TIER_LIMITS));
  }

  @Post('cases')
  @ApiOperation({ summary: 'Start (or resume) a KYC case for a target tier' })
  start(@CurrentUser() user: AuthUser, @Body() dto: StartCaseDto) {
    return this.kyc.startCase(user.sub, dto.targetTier, dto.type);
  }

  @Get('cases')
  @ApiOperation({ summary: 'List the current user KYC cases' })
  async myCases(@CurrentUser() user: AuthUser) {
    return wholeList(await this.kyc.userCases(user.sub));
  }

  /**
   * The caller's own case. It answered any case to any signed-in account until
   * the Phase 0–7 audit — the comment said ownership was "enforced via user
   * cases", and nothing enforced it (M01 §10 "IDOR on sessions/kyc").
   */
  @Get('cases/:id')
  @ApiOperation({ summary: 'Get one of your KYC cases' })
  getCase(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.kyc.ownCaseView(user.sub, id);
  }

  @Post('cases/:id/documents')
  @ApiOperation({ summary: 'Add a document to a case (OCR extraction runs)' })
  addDoc(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: AddDocumentDto) {
    return this.kyc.addDocument(user.sub, id, dto.docType, dto.storageKey);
  }

  @Post('cases/:id/liveness')
  @ApiOperation({ summary: 'Run the liveness selfie check' })
  liveness(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: LivenessDto) {
    return this.kyc.livenessCheck(user.sub, id, dto.selfieKey);
  }

  @Post('cases/:id/submit')
  @ApiOperation({ summary: 'Submit the case for screening + decision' })
  submit(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.kyc.submit(user.sub, id);
  }
}
