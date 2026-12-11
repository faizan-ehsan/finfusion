import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { DeviceService } from './device.service.js';
import { TrustDeviceDto, AntiPhishingDto } from '../identity/identity.dto.js';
import { wholeList } from '@finfusion/dto';

@ApiTags('devices')
@ApiBearerAuth()
@Controller()
export class DeviceController {
  constructor(private readonly devices: DeviceService) {}

  @Get('devices')
  @ApiOperation({ summary: 'List the user known devices' })
  async list(@CurrentUser() user: AuthUser) {
    return wholeList(await this.devices.list(user.sub));
  }

  @Patch('devices/:id/trust')
  @HttpCode(204)
  @ApiOperation({ summary: 'Trust or untrust a device' })
  async trust(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: TrustDeviceDto,
  ): Promise<void> {
    await this.devices.setTrusted(user.sub, id, dto.trusted);
  }

  @Delete('devices/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a device' })
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.devices.remove(user.sub, id);
  }

  @Get('security/anti-phishing')
  @ApiOperation({ summary: 'Get the account anti-phishing code (shown in emails)' })
  async getCode(@CurrentUser() user: AuthUser): Promise<{ code: string | null }> {
    return { code: await this.devices.getAntiPhishingCode(user.sub) };
  }

  @Put('security/anti-phishing')
  @HttpCode(204)
  @ApiOperation({ summary: 'Set the account anti-phishing code' })
  async setCode(@CurrentUser() user: AuthUser, @Body() dto: AntiPhishingDto): Promise<void> {
    await this.devices.setAntiPhishingCode(user.sub, dto.code);
  }
}
