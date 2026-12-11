import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, type AuthUser } from '@finfusion/platform';
import { NotificationService } from './notification.service.js';
import { SendEmailDto, SendNotificationDto, SetPreferenceDto, PushTokenDto, UpdateSettingsDto } from './notification.dto.js';
import { wholeList } from '@finfusion/dto';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationController {
  constructor(private readonly notify: NotificationService) {}

  /**
   * INTERNAL service-to-service only, guarded by the shared INTERNAL_API_KEY.
   * It takes an arbitrary `userId`, so a plain user bearer token must never be
   * enough to reach it — otherwise any signed-in account could push
   * notifications to any other account.
   *
   * ## `@SkipThrottle()` and why the throttle here was actively harmful
   *
   * `@Public()` without it meant the rate limiter treated this route like any
   * anonymous endpoint — and its only caller is a *relay*, which legitimately
   * sends one request per event. A busy minute, a payout batch, or two
   * verification runs back to back would exceed the anonymous allowance and the
   * relay would start getting 429s.
   *
   * That is worse than it sounds, because the failure feeds itself: a rejected
   * notification fails the whole outbox row, the row retries, the retries add
   * load, and the batch of fifty fills with poisoned rows that starve every new
   * event behind them. P4.8's live walk found it as "the round-up never
   * arrived" — the payment was fine, the round-up was fine, and its outbox row
   * was queued behind dozens of `pay.p2p.sent` rows retrying against a
   * throttled notifier.
   *
   * Skipping the throttle costs nothing: the internal key below is the actual
   * control, and it is a shared secret rather than a rate.
   */
  @Public()
  @SkipThrottle()
  @Post('send')
  @ApiOperation({ summary: 'Send a notification (internal service-to-service)' })
  send(@Body() dto: SendNotificationDto, @Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.notify.send(dto);
  }

  /**
   * INTERNAL, like `send` and for the same reasons (internal key, no throttle):
   * an email to an address with no account behind it. The merchant service's
   * relay uses it for an invoice sent to a customer known only by email.
   */
  @Public()
  @SkipThrottle()
  @Post('send-email')
  @ApiOperation({ summary: 'Email a rendered template to an address with no account (internal service-to-service)' })
  sendEmail(@Body() dto: SendEmailDto, @Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    return this.notify.sendEmail(dto);
  }

  @Get()
  @ApiOperation({ summary: 'List the current user in-app inbox' })
  async inbox(@CurrentUser() user: AuthUser, @Query('unread') unread?: string) {
    return wholeList(await this.notify.listInbox(user.sub, unread === 'true'));
  }

  @Patch(':id/read')
  @HttpCode(204)
  @ApiOperation({ summary: 'Mark a notification read' })
  async read(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.notify.markRead(user.sub, id);
  }

  @Post('read-all')
  @HttpCode(204)
  @ApiOperation({ summary: 'Mark all notifications read' })
  async readAll(@CurrentUser() user: AuthUser): Promise<void> {
    await this.notify.markAllRead(user.sub);
  }

  @Get('preferences')
  @ApiOperation({ summary: 'Get notification preferences' })
  async prefs(@CurrentUser() user: AuthUser) {
    return wholeList(await this.notify.getPreferences(user.sub));
  }

  @Put('preferences')
  @ApiOperation({ summary: 'Update a category preference' })
  setPref(@CurrentUser() user: AuthUser, @Body() dto: SetPreferenceDto) {
    const { category, ...channels } = dto;
    return this.notify.setPreference(user.sub, category, channels);
  }

  @Get('settings')
  @ApiOperation({ summary: 'Quiet hours and the daily digest' })
  settings(@CurrentUser() user: AuthUser) {
    return this.notify.getSettings(user.sub);
  }

  @Put('settings')
  @ApiOperation({ summary: 'Set quiet hours (no push or SMS between two times, security notices excepted) and the daily digest' })
  setSettings(@CurrentUser() user: AuthUser, @Body() dto: UpdateSettingsDto) {
    return this.notify.setSettings(user.sub, {
      quietHours: { enabled: dto.quietEnabled, start: dto.quietStart, end: dto.quietEnd },
      timeZone: dto.timeZone,
      digest: { enabled: dto.digestEnabled, hour: dto.digestHour },
    });
  }

  @Post('push-tokens')
  @HttpCode(204)
  @ApiOperation({ summary: 'Register a device push token' })
  async pushToken(@CurrentUser() user: AuthUser, @Body() dto: PushTokenDto): Promise<void> {
    await this.notify.registerPushToken(user.sub, dto.platform, dto.token);
  }
}
