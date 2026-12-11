import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { uid } from '../merchants/merchants.controller.js';
import { parseMode } from '../acquiring/common.js';
import { WebhooksService } from './webhooks.service.js';
import { CreateWebhookEndpointDto, RedriveWebhookDto, RotateWebhookSecretDto, UpdateWebhookEndpointDto } from './webhooks.dto.js';
import { MAX_ATTEMPTS, RETRY_DELAYS_SECONDS } from './policy.js';
import { WEBHOOK_TOLERANCE_SECONDS } from './signing.js';
import { SandboxClock } from '../acquiring/sandbox-clock.js';

const MODE = { name: 'mode', required: false, enum: ['test', 'live'], description: 'Defaults to every mode for endpoints, test for events' };

/**
 * Webhooks and the event log in the portal (screen #29, "Developers →
 * Webhooks"): endpoints, signing secrets, the delivery log with every attempt,
 * resend and redrive, test pings, and what became of each event.
 *
 * Sending by hand — a test ping, a resend — makes this service POST to a URL
 * the merchant chose, so those two routes carry a tighter rate limit than the
 * portal's default: the button is for a person, not for a script hammering
 * someone else's server through us.
 */
@ApiTags('merchant-webhooks')
@ApiBearerAuth()
@Controller('merchants/:merchantId')
export class WebhooksController {
  constructor(
    private readonly webhooks: WebhooksService,
    private readonly clock: SandboxClock,
  ) {}

  @Get('webhook-event-types')
  @ApiOperation({ summary: 'The event types an endpoint can subscribe to, with the delivery policy' })
  eventTypes() {
    // The whole catalogue, so the standard envelope says so (doc 12 §4); the
    // delivery policy rides beside it.
    return {
      ...wholeList(this.webhooks.eventTypes()),
      policy: {
        maxAttempts: MAX_ATTEMPTS,
        retryDelaysSeconds: RETRY_DELAYS_SECONDS,
        signatureToleranceSeconds: WEBHOOK_TOLERANCE_SECONDS,
        /** ADR-014 §6: the sandbox runs the retry schedule on its own clock. */
        sandboxDaySeconds: this.clock.dayLengthSeconds,
      },
    };
  }

  // --- Endpoints ---------------------------------------------------------------------

  @Get('webhooks')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Endpoints, with their health and the last 24 hours of deliveries' })
  async list(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Query('mode') mode?: string) {
    return wholeList(await this.webhooks.list(merchantId, uid(user), mode ? parseMode(mode) : undefined));
  }

  @Post('webhooks')
  @ApiOperation({ summary: 'Add an endpoint. Its signing secret is in the response. Live needs KYB and a step-up.' })
  create(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Body() dto: CreateWebhookEndpointDto) {
    return this.webhooks.create(merchantId, { sub: uid(user), stepUp: user?.stepUp }, dto);
  }

  @Get('webhooks/:endpointId')
  @ApiOperation({ summary: 'One endpoint' })
  get(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ) {
    return this.webhooks.get(merchantId, uid(user), endpointId);
  }

  @Patch('webhooks/:endpointId')
  @ApiOperation({ summary: 'Change the URL, events or description, or switch the endpoint off and on' })
  update(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: UpdateWebhookEndpointDto,
  ) {
    return this.webhooks.update(merchantId, uid(user), endpointId, dto);
  }

  @Delete('webhooks/:endpointId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete an endpoint and its delivery log' })
  async remove(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ): Promise<void> {
    await this.webhooks.remove(merchantId, uid(user), endpointId);
  }

  @Post('webhooks/:endpointId/secret')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reveal the signing secret (audited; a live one needs a step-up)' })
  revealSecret(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ) {
    return this.webhooks.revealSecret(merchantId, { sub: uid(user), stepUp: user?.stepUp }, endpointId);
  }

  @Post('webhooks/:endpointId/rotate-secret')
  @HttpCode(200)
  @ApiOperation({ summary: 'A new signing secret; the old one keeps signing for the grace period' })
  rotateSecret(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: RotateWebhookSecretDto,
  ) {
    return this.webhooks.rotateSecret(merchantId, { sub: uid(user), stepUp: user?.stepUp }, endpointId, dto);
  }

  @Post('webhooks/:endpointId/test')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Send a webhook.test event now and answer how it went' })
  sendTest(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
  ) {
    return this.webhooks.sendTest(merchantId, uid(user), endpointId);
  }

  @Post('webhooks/:endpointId/redrive')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Queue every dead or cancelled delivery to this endpoint again — after fixing it' })
  redrive(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Body() dto: RedriveWebhookDto,
  ) {
    return this.webhooks.redrive(merchantId, uid(user), endpointId, dto);
  }

  @Get('webhooks/:endpointId/deliveries')
  @ApiOperation({ summary: 'The delivery log, newest first; filter by status or event type' })
  deliveries(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('endpointId', ParseUUIDPipe) endpointId: string,
    @Query('status') status?: string,
    @Query('eventType') eventType?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.webhooks.deliveries(merchantId, uid(user), endpointId, { status, eventType, limit, cursor });
  }

  // --- Deliveries -------------------------------------------------------------------

  @Get('webhook-deliveries/:deliveryId')
  @ApiOperation({ summary: 'One delivery with every attempt and the body sent' })
  delivery(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('deliveryId', ParseUUIDPipe) deliveryId: string,
  ) {
    return this.webhooks.delivery(merchantId, uid(user), deliveryId);
  }

  @Post('webhook-deliveries/:deliveryId/resend')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Send this event again now (a waiting retry is brought forward; anything else is replayed)' })
  resend(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('deliveryId', ParseUUIDPipe) deliveryId: string,
  ) {
    return this.webhooks.resend(merchantId, uid(user), deliveryId);
  }

  // --- The event log ------------------------------------------------------------------

  @Get('events')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'The event log — what webhooks deliver — with each event’s delivery outcome' })
  events(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('type') type?: string,
    @Query('objectId') objectId?: string,
  ) {
    return this.webhooks.eventLog(merchantId, uid(user), parseMode(mode), { limit, cursor, type, objectId });
  }

  @Get('events/:eventId')
  @ApiOperation({ summary: 'One event and every delivery made of it' })
  event(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
  ) {
    return this.webhooks.event(merchantId, uid(user), eventId);
  }
}
