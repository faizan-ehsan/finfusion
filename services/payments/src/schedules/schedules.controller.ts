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
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { SchedulesService } from './schedules.service.js';
import { CreateScheduleDto, UpdateScheduleDto } from './schedules.dto.js';
import { parseLimit } from '../common/pagination.js';

@ApiTags('scheduled')
@ApiBearerAuth()
@Controller('scheduled')
export class SchedulesController {
  constructor(private readonly schedules: SchedulesService) {}

  /**
   * Creating a schedule can demand step-up, and that is the point.
   *
   * A run happens with nobody present, so re-authentication is unanswerable
   * then. Checking at creation authorises the standing instruction once, with
   * the same rigour a single send of that size would face — otherwise
   * "schedule it for a minute from now" would be a way around the prompt.
   */
  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a recurring or future-dated payment' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateScheduleDto,
    @Headers('idempotency-key') key?: string,
  ) {
    if (!key || key.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }
    return this.schedules.create(
      { userId: user.sub, tier: user.tier, hasStepUp: user.stepUp === true, idempotencyKey: key },
      dto,
    );
  }

  @Get()
  @ApiOperation({ summary: 'My schedules, newest first' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  list(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.schedules.list(user.sub, parseLimit(limit), cursor);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One schedule, with its next run' })
  one(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.schedules.view(user.sub, id);
  }

  @Get(':id/runs')
  @ApiOperation({ summary: 'What this schedule has done — fired, failed and why' })
  runs(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.schedules.runs(user.sub, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Pause, resume, rename, or bring the end date forward' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateScheduleDto,
  ) {
    return this.schedules.update(user.sub, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Cancel a schedule. Payments already made stay made.' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.schedules.cancel(user.sub, id);
  }
}
