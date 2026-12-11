import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Audited, CurrentUser, type AuthUser } from '@finfusion/platform';
import { KycService } from './kyc.service.js';
import { DecisionDto } from './kyc.dto.js';
import { wholeList } from '@finfusion/dto';

/**
 * Admin/compliance KYC review queue (admin #9, #10).
 *
 * Until the admin RBAC module (M13) a reviewer is whoever
 * `PLATFORM_REVIEWER_IDS` lists — the same interim rule as the merchant
 * service's dispute reviewers and the engagement service's agent reviewers —
 * and never the person the case is about. Before the Phase 0–7 audit these
 * routes needed only a signed-in account, so anyone could approve their own
 * identity to Tier 2.
 */
@ApiTags('admin-kyc')
@ApiBearerAuth()
@Controller('admin/kyc')
export class AdminKycController {
  constructor(private readonly kyc: KycService) {}

  @Get('queue')
  @ApiOperation({ summary: 'Cases awaiting review, longest wait first, with SLA aging' })
  async queue(@CurrentUser() user: AuthUser) {
    this.kyc.assertReviewer(user.sub);
    return wholeList(await this.kyc.reviewQueue());
  }

  @Get('cases/:id')
  @ApiOperation({ summary: 'Get a case for review, with the fields OCR extracted' })
  getCase(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.kyc.reviewerCaseView(user.sub, id);
  }

  @Post('cases/:id/decision')
  // A compliance decision is the archetype of an action that must be traceable
  // to a person (doc 16 §audit): who decided which case, when, and whether it held.
  @Audited('kyc.case.decided')
  @ApiOperation({ summary: 'Approve / reject / request more info' })
  decide(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: DecisionDto) {
    return this.kyc.reviewerDecide(user.sub, id, dto.decision, dto.reason);
  }
}
