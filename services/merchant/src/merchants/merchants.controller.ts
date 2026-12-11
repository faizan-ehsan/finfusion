import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { MerchantsService } from './merchants.service.js';
import { CreateMerchantDto, KybDocumentDto, SetUbosDto, UpdateMerchantDto } from './merchants.dto.js';
import { MEMBER_ROLES } from '../db/schema.js';
import { INVITABLE_ROLES, ROLE_DESCRIPTIONS, ROLE_PERMISSIONS } from '../access/rbac.js';

export function uid(user: AuthUser | undefined): string {
  if (!user?.sub) throw new UnauthorizedException();
  return user.sub;
}

/**
 * The merchant portal's business routes (JWT). Every route that names a
 * merchant goes through `MerchantAccess`, so a stranger's merchant id is a 404
 * and a teammate without the permission is a 403 that says which one.
 */
@ApiTags('merchants')
@ApiBearerAuth()
@Controller('merchants')
export class MerchantsController {
  constructor(private readonly merchants: MerchantsService) {}

  @Post()
  @ApiOperation({ summary: 'Register a business. The caller becomes its owner; test mode works at once.' })
  create(@CurrentUser() user: AuthUser | undefined, @Body() dto: CreateMerchantDto) {
    return this.merchants.create(uid(user), dto);
  }

  @Get()
  @ApiOperation({ summary: 'Businesses the caller belongs to, with their role in each' })
  async list(@CurrentUser() user: AuthUser | undefined) {
    return wholeList(await this.merchants.listMine(uid(user)));
  }

  /** A literal before `:id`, so it is never parsed as one. */
  @Get('roles')
  @ApiOperation({ summary: 'Team roles, what each may do, and which may be invited' })
  roles() {
    const data = MEMBER_ROLES.map((role) => ({
      role,
      description: ROLE_DESCRIPTIONS[role],
      permissions: ROLE_PERMISSIONS[role],
      invitable: INVITABLE_ROLES.includes(role),
    }));
    return { data, meta: { count: data.length, hasMore: false, nextCursor: null } };
  }

  @Get(':id')
  @ApiOperation({ summary: 'One business, with the caller’s role and permissions' })
  view(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.merchants.view(id, uid(user));
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update business details. Verified fields are locked once KYB is in review.' })
  update(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMerchantDto,
  ) {
    return this.merchants.update(id, uid(user), dto);
  }

  @Put(':id/owners')
  @ApiOperation({ summary: 'Replace the declared beneficial owners and directors (KYB)' })
  async owners(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetUbosDto,
  ) {
    return wholeList(await this.merchants.setUbos(id, uid(user), dto.ubos));
  }

  @Get(':id/kyb')
  @ApiOperation({ summary: 'Verification status, checklist and documents' })
  kyb(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.merchants.kyb(id, uid(user));
  }

  @Post(':id/kyb/documents')
  @HttpCode(200)
  @ApiOperation({ summary: 'Attach a business document (incorporation, UBO declaration, director ID)' })
  document(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: KybDocumentDto,
  ) {
    return this.merchants.addKybDocument(id, uid(user), dto.docType, dto.storageKey);
  }

  @Post(':id/kyb/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Submit for review. Refused, with every missing item, until the checklist is complete.' })
  submit(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.merchants.submitKyb(id, uid(user));
  }
}
