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
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { wholeList } from '@finfusion/dto';
import { TeamService } from './team.service.js';
import { ChangeRoleDto, InviteDto, SetPrefsDto } from './team.dto.js';
import { uid } from '../merchants/merchants.controller.js';

/** Team, invitations sent, notification preferences and the audit trail — per merchant. */
@ApiTags('merchant-team')
@ApiBearerAuth()
@Controller('merchants/:id')
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get('members')
  @ApiOperation({ summary: 'The team, with each person’s role' })
  async members(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return wholeList(await this.team.members(id, uid(user)));
  }

  @Patch('members/:userId')
  @ApiOperation({ summary: 'Change a teammate’s role. Only the owner can make or unmake an admin.' })
  async changeRole(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) target: string,
    @Body() dto: ChangeRoleDto,
  ) {
    return wholeList(await this.team.changeRole(id, uid(user), target, dto.role));
  }

  @Delete('members/:userId')
  @ApiOperation({ summary: 'Remove a teammate — or pass your own id to leave' })
  remove(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) target: string,
  ) {
    return this.team.remove(id, uid(user), target);
  }

  @Get('invites')
  @ApiOperation({ summary: 'Invitations waiting for an answer' })
  async invites(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return wholeList(await this.team.pendingInvites(id, uid(user)));
  }

  @Post('invites')
  @ApiOperation({ summary: 'Invite a FinFusion user by @tag, email or phone' })
  invite(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: InviteDto) {
    return this.team.invite(id, uid(user), dto.handle, dto.role);
  }

  @Delete('invites/:inviteId')
  @ApiOperation({ summary: 'Withdraw an invitation' })
  revoke(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('inviteId', ParseUUIDPipe) inviteId: string,
  ) {
    return this.team.revokeInvite(id, uid(user), inviteId);
  }

  @Get('notification-prefs')
  @ApiOperation({ summary: 'Which merchant alerts the caller receives' })
  async prefs(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return wholeList(await this.team.prefs(id, uid(user)));
  }

  @Put('notification-prefs')
  @ApiOperation({ summary: 'Turn merchant alerts on or off, for the caller only' })
  async setPrefs(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetPrefsDto,
  ) {
    return wholeList(await this.team.setPrefs(id, uid(user), dto.prefs));
  }

  @Get('audit')
  @ApiOperation({ summary: 'Who did what, newest first (cursor-paginated)' })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  audit(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.team.auditTrail(id, uid(user), cursor, limit);
  }
}

/** Invitations addressed to the caller, across every business. */
@ApiTags('merchant-team')
@ApiBearerAuth()
@Controller('merchant-invites')
export class MyInvitesController {
  constructor(private readonly team: TeamService) {}

  @Get()
  @ApiOperation({ summary: 'Invitations waiting for the caller' })
  async mine(@CurrentUser() user: AuthUser | undefined) {
    return wholeList(await this.team.myInvites(uid(user)));
  }

  @Post(':inviteId/accept')
  @HttpCode(200)
  @ApiOperation({ summary: 'Join the team' })
  accept(@CurrentUser() user: AuthUser | undefined, @Param('inviteId', ParseUUIDPipe) inviteId: string) {
    return this.team.accept(uid(user), inviteId);
  }

  @Post(':inviteId/decline')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decline the invitation' })
  decline(@CurrentUser() user: AuthUser | undefined, @Param('inviteId', ParseUUIDPipe) inviteId: string) {
    return this.team.decline(uid(user), inviteId);
  }
}
