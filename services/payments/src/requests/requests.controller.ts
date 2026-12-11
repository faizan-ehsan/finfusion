import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Throttle, type AuthUser } from '@finfusion/platform';
import { RequestsService } from './requests.service.js';
import { CreateRequestDto, CreateSplitDto } from './requests.dto.js';
import { parseLimit } from '../common/pagination.js';

@ApiTags('payments')
@ApiBearerAuth()
@Controller('payments')
export class RequestsController {
  constructor(private readonly requests: RequestsService) {}

  @Post('request')
  @HttpCode(201)
  @ApiOperation({ summary: 'Ask one or more people for money' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateRequestDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.requests.createRequest(user.sub, requireKey(key), dto);
  }

  @Post('split')
  @HttpCode(201)
  @ApiOperation({ summary: 'Split a bill — derives each share from the total' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  split(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateSplitDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.requests.createSplit(user.sub, requireKey(key), dto);
  }

  @Get('requests')
  @ApiOperation({ summary: 'Requests I sent, or ones I have been asked to pay' })
  @ApiQuery({ name: 'direction', enum: ['incoming', 'outgoing'], required: false })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'cursor', required: false, description: 'Opaque; echo back `meta.nextCursor`' })
  list(
    @CurrentUser() user: AuthUser,
    @Query('direction') direction?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const dir = direction === 'outgoing' ? 'outgoing' : 'incoming';
    return this.requests.list(user.sub, dir, parseLimit(limit), cursor);
  }

  @Get('requests/:id')
  @ApiOperation({ summary: 'One request with its participants and progress' })
  one(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.view(user.sub, id);
  }

  /**
   * Settling a request is a *send*, so it carries the same authority as one —
   * step-up included. Being asked for money is not evidence that paying is safe;
   * an unsolicited request is exactly how this would be abused.
   */
  @Post('requests/:id/pay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pay my share of a request' })
  pay(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.pay(
      {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        // Replaced by a key derived from the request item — a client-chosen key
        // could be reused across two different shares.
        idempotencyKey: `request:${id}:${user.sub}`,
      },
      id,
    );
  }

  @Post('requests/:id/decline')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decline my share of a request' })
  decline(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.decline(user.sub, id);
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel a request I sent (paid shares stay paid)' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.cancel(user.sub, id);
  }

  /**
   * Throttled on top of the per-participant cooldown the service enforces.
   * The cooldown protects the recipient; this protects the notification sink
   * from an organiser holding down the button.
   */
  @Post('requests/:id/remind')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Nudge participants who have not paid' })
  remind(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.remind(user.sub, id);
  }
}

function requireKey(key: string | undefined): string {
  if (!key || key.length < 8) {
    throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
  }
  return key;
}
