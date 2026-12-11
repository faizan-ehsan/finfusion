import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { DirectoryService } from './directory.service.js';
import { parseLimit } from '../common/pagination.js';

@ApiTags('payments')
@ApiBearerAuth()
@Controller('payments')
export class DirectoryController {
  constructor(private readonly directory: DirectoryService) {}

  @Get('recents')
  @ApiOperation({ summary: 'People recently paid or paid by, most recent first' })
  async recents(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    // A bounded, ordered list rather than a cursor page: the recipient picker
    // shows a handful and then falls back to search. Paginating it would be an
    // interface nobody uses.
    return this.directory.recents(user.sub, parseLimit(limit));
  }

  @Get('favorites')
  @ApiOperation({ summary: 'Starred contacts, in the same shape as recents' })
  async favorites(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.directory.favorites(user.sub, parseLimit(limit));
  }
}
