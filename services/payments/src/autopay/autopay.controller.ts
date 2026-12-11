import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { AutopayService } from './autopay.service.js';
import { CreateAutopayDto, UpdateAutopayDto } from './autopay.dto.js';
import { wholeList } from '../common/pagination.js';

@ApiTags('autopay')
@ApiBearerAuth()
@Controller('autopay')
export class AutopayController {
  constructor(private readonly autopay: AutopayService) {}

  @Get()
  @ApiOperation({ summary: 'Auto-pay rules for the signed-in user' })
  async list(@CurrentUser() user: AuthUser) {
    return wholeList(await this.autopay.list(user.sub));
  }

  /**
   * Create a rule.
   *
   * Step-up is demanded here, not at execution: nobody is present when this
   * runs, so a re-authentication prompt would be unanswerable then — and
   * skipping it then would make a rule a way to spend money that a single
   * payment of the same size would have challenged.
   */
  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create an auto-pay rule (step-up required)' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Client-generated key. Replaying it returns the original rule.',
  })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateAutopayDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (!idempotencyKey || idempotencyKey.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }
    return this.autopay.create(
      {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        idempotencyKey,
      },
      dto,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'One auto-pay rule' })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.autopay.get(user.sub, id);
  }

  /** The attempt log — what happened each billing period, and why. */
  @Get(':id/runs')
  @ApiOperation({ summary: 'Per-period outcomes for a rule' })
  async runs(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return wholeList(await this.autopay.runs(user.sub, id));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Enable, disable, or change a rule (raising the cap needs step-up)' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAutopayDto,
  ) {
    return this.autopay.update(
      { userId: user.sub, tier: user.tier, hasStepUp: user.stepUp === true },
      id,
      dto,
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Cancel a rule' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.autopay.cancel(user.sub, id);
  }
}
