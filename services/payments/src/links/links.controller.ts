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
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, Throttle, type AuthUser } from '@finfusion/platform';
import { LinksService } from './links.service.js';
import { CreateLinkDto, PayLinkDto } from './links.dto.js';
import { parseLimit } from '../common/pagination.js';

/** Owner-facing routes. Authenticated like everything else. */
@ApiTags('links')
@ApiBearerAuth()
@Controller('links')
export class LinksController {
  constructor(private readonly links: LinksService) {}

  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a payment link' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateLinkDto,
    @Headers('idempotency-key') key?: string,
  ) {
    if (!key || key.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }
    return this.links.create(user.sub, key, dto);
  }

  @Get()
  @ApiOperation({ summary: 'My payment links, newest first' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  list(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.links.list(user.sub, parseLimit(limit), cursor);
  }

  /**
   * Deliberately no `GET /links/:id`.
   *
   * M03 §8 gives the public route as `GET /links/:token`, and an owner route on
   * the same shape would shadow it — Nest matches in declaration order, so one
   * of the two would silently never fire. The list already returns the full
   * owner view of every link, token and share URL included, so nothing is lost
   * by not having a second way to fetch one.
   */

  @Get(':id/payments')
  @ApiOperation({ summary: 'Who has paid this link' })
  payments(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.links.payments(user.sub, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Cancel a link so it can no longer be paid' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.links.cancel(user.sub, id);
  }
}

/**
 * The public checkout, reached by anyone holding the link.
 *
 * These are the only unauthenticated routes in the system that touch money, so
 * both are throttled and both verify the token's signature before any database
 * work. Every failure — forged token, unknown link, cancelled, expired, or a
 * one-time link already paid — is the same 404: a visitor either can pay or
 * cannot, and which of five reasons applies is not theirs to enumerate.
 */
@ApiTags('links')
@Controller('links')
export class PublicLinksController {
  constructor(private readonly links: LinksService) {}

  @Public()
  @Get(':token')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'What this payment link is for (public)' })
  view(@Param('token') token: string) {
    return this.links.publicView(token);
  }

  /**
   * Tighter than the view: this one moves money. Ten a minute per IP is far
   * more than a person filling in a checkout form needs, and far less than
   * anything automated would want.
   */
  @Public()
  @Post(':token/pay')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Pay a link as a guest (public, capped)' })
  payAsGuest(@Param('token') token: string, @Body() dto: PayLinkDto) {
    return this.links.pay(token, dto, { guest: true });
  }
}

/**
 * Paying a link while signed in.
 *
 * A separate authenticated route rather than a flag on the public one: an
 * endpoint whose behaviour — and posting scheme — changes depending on whether
 * a bearer token happened to be present is one refactor away from letting a
 * guest take the registered path or vice versa.
 */
@ApiTags('links')
@ApiBearerAuth()
@Controller('links')
export class LinkPaymentController {
  constructor(private readonly links: LinksService) {}

  @Post(':token/pay-signed-in')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pay a link as a signed-in user (runs the ordinary send path)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  pay(
    @CurrentUser() user: AuthUser,
    @Param('token') token: string,
    @Body() dto: PayLinkDto,
    @Headers('idempotency-key') key?: string,
  ) {
    if (!key || key.length < 8) {
      throw new BadRequestException('Idempotency-Key header is required (min 8 chars)');
    }
    return this.links.pay(token, dto, {
      ctx: {
        userId: user.sub,
        tier: user.tier,
        hasStepUp: user.stepUp === true,
        idempotencyKey: key,
      },
    });
  }
}
