import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { LedgerService } from './ledger.service.js';
import { InvariantService } from './invariant.service.js';
import { parseLimit } from '../common/pagination.js';

/**
 * Ledger reads. Posting is INTERNAL-ONLY (via domain services — FX, funding,
 * transfers); there is deliberately no public "post arbitrary entry" endpoint.
 * NOTE: role enforcement for the admin explorer arrives with M13 RBAC.
 */
@ApiTags('ledger')
@ApiBearerAuth()
@Controller('ledger')
export class LedgerController {
  constructor(
    private readonly ledger: LedgerService,
    private readonly invariant: InvariantService,
  ) {}

  @Get('entries')
  @ApiOperation({ summary: 'List recent journal entries with their postings (cursor-paginated)' })
  async list(
    @Query('limit') limit?: string,
    @Query('type') type?: string,
    @Query('cursor') cursor?: string,
  ) {
    // Returns { data, meta: { nextCursor, hasMore } } per api-standards §4.
    return this.ledger.listEntries(parseLimit(limit), type || undefined, cursor);
  }

  @Get('entries/:id')
  @ApiOperation({ summary: 'Get one journal entry with its debit/credit legs' })
  entry(@Param('id') id: string) {
    return this.ledger.getEntry(id);
  }

  @Get('accounts/:code/balance')
  @ApiOperation({ summary: 'Signed balance of a ledger account (CR-positive)' })
  async balance(@Param('code') code: string) {
    const bal = await this.ledger.accountBalance(code);
    return { account: code, balanceMinor: bal.toString() };
  }

  @Get('invariant')
  @ApiOperation({ summary: 'Latest global-balance invariant result (must be ok:true)' })
  invariantStatus() {
    return this.invariant.lastResult;
  }
}
