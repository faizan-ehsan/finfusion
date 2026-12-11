import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, type AuthUser } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { ApiKeysService, type ApiPrincipal } from './api-keys.service.js';
import { CreateApiKeyDto, RotateApiKeyDto, UpdateApiKeyDto } from './api-keys.dto.js';
import { API_PERMISSIONS, API_PERMISSION_PRESETS } from './api-permissions.js';
import { ApiKeyGuard, CurrentApiKey, RATE_LIMIT_PER_MINUTE } from './api-key.guard.js';
import { TOLERANCE_SECONDS } from './signing.js';
import { uid } from '../merchants/merchants.controller.js';

/** API keys in the portal (#28): create, rotate, restrict, revoke. The secret is returned once. */
@ApiTags('merchant-developers')
@ApiBearerAuth()
@Controller('merchants/:id/api-keys')
export class ApiKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  @Get()
  @ApiOperation({ summary: 'Every key, with a hint of each secret and never the secret' })
  async list(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return wholeList(await this.keys.list(id, uid(user)));
  }

  @Get('permissions')
  @ApiOperation({ summary: 'The permissions a key can carry, and the portal’s presets' })
  permissions() {
    return {
      permissions: API_PERMISSIONS,
      presets: API_PERMISSION_PRESETS,
      signing: { toleranceSeconds: TOLERANCE_SECONDS, rateLimitPerMinute: RATE_LIMIT_PER_MINUTE },
    };
  }

  @Post()
  @ApiOperation({ summary: 'Issue a key. The secret is in this response and nowhere else. Live keys need KYB and a step-up.' })
  create(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateApiKeyDto) {
    return this.keys.create(id, { sub: uid(user), stepUp: user?.stepUp }, dto);
  }

  @Patch(':keyId')
  @ApiOperation({ summary: 'Rename, change permissions, or change the IP allowlist' })
  update(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('keyId', ParseUUIDPipe) keyId: string,
    @Body() dto: UpdateApiKeyDto,
  ) {
    return this.keys.update(id, uid(user), keyId, dto);
  }

  @Post(':keyId/rotate')
  @HttpCode(200)
  @ApiOperation({ summary: 'New secret; the old one works for a grace period, or stops at once if compromised' })
  rotate(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('keyId', ParseUUIDPipe) keyId: string,
    @Body() dto: RotateApiKeyDto,
  ) {
    return this.keys.rotate(id, { sub: uid(user), stepUp: user?.stepUp }, keyId, dto);
  }

  @Delete(':keyId')
  @ApiOperation({ summary: 'Revoke at once' })
  revoke(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('keyId', ParseUUIDPipe) keyId: string,
  ) {
    return this.keys.revoke(id, uid(user), keyId);
  }
}

/**
 * The merchant server API — what a merchant's backend calls with a signed
 * request. Its own prefix, `/merchant-api`, and not `/payments` or `/refunds`:
 * those belong to the payments service at the gateway, and a route that takes
 * an API key must never sit behind a prefix whose other routes take a user's
 * token. Two authentication models, two prefixes.
 */
@ApiTags('merchant-api')
@ApiHeader({ name: 'X-FF-Key', required: true })
@ApiHeader({ name: 'X-FF-Timestamp', required: true, description: 'Unix seconds; within five minutes of the server clock' })
@ApiHeader({ name: 'X-FF-Nonce', required: true, description: 'New for every request: 16–64 of [A-Za-z0-9_-]' })
@ApiHeader({ name: 'X-FF-Signature', required: true, description: 'v1=HMAC-SHA256(secret, "<ts>.<nonce>.<METHOD>.<path>.<sha256(body)>")' })
@Public()
@SkipThrottle()
@UseGuards(ApiKeyGuard)
@Controller('merchant-api')
export class MerchantApiAccountController {
  @Get('account')
  @ApiOperation({ summary: 'Who this key acts as — the first call an integration makes to check its signing' })
  account(@CurrentApiKey() key: ApiPrincipal) {
    return {
      merchantId: key.merchant.id,
      businessName: key.merchant.displayName,
      keyId: key.keyId,
      mode: key.mode,
      permissions: key.permissions,
      defaultAsset: key.merchant.defaultAsset,
      liveEnabled: key.merchant.liveEnabledAt !== null,
    };
  }
}
