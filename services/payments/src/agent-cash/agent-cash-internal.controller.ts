import { BadRequestException, Body, Controller, Headers, HttpCode, Param, ParseUUIDPipe, Post, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { AgentCashService, type AgentCashOperation } from './agent-cash.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertInternal(key: string | undefined): void {
  const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
  if (key !== expected) throw new UnauthorizedException('Invalid internal key');
}

function uuid(value: unknown, name: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new BadRequestException(`${name} must be a uuid`);
  return value;
}

function minor(value: unknown, name: string, allowZero = false): bigint {
  const ok = typeof value === 'string' && (allowZero ? /^(0|[1-9]\d{0,36})$/ : /^[1-9]\d{0,36}$/).test(value);
  if (!ok) throw new BadRequestException(`${name} must be a ${allowZero ? 'non-negative' : 'positive'} integer string of minor units`);
  return BigInt(value);
}

function operation(body: Record<string, unknown>): AgentCashOperation {
  if (body?.asset !== 'PKR') throw new BadRequestException('asset must be PKR (ADR-019 §2)');
  if (typeof body.agentName !== 'string' || body.agentName.length < 1) throw new BadRequestException('agentName is required');
  if (typeof body.agentCode !== 'string' || !/^FA[0-9]{6}$/.test(body.agentCode)) throw new BadRequestException('agentCode must be FA and six digits');
  return {
    id: uuid(body.id, 'id'),
    userId: uuid(body.userId, 'userId'),
    agentId: uuid(body.agentId, 'agentId'),
    agentName: body.agentName.slice(0, 120),
    agentCode: body.agentCode,
    asset: 'PKR',
    amountMinor: minor(body.amountMinor, 'amountMinor'),
    feeMinor: minor(body.feeMinor ?? '0', 'feeMinor', true),
  };
}

/**
 * The engagement service's route into a customer's limits and feed for cash at
 * an agent (P7.2). Internal only; no gateway prefix reaches `/internal`.
 */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/agent-cash')
export class AgentCashInternalController {
  constructor(private readonly cash: AgentCashService) {}

  @Post('cash-out/authorize')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check a customer’s limits for a cash-out (amount + fee) and record it pending (internal)' })
  authorize(@Headers('x-internal-key') key: string | undefined, @Body() body: Record<string, unknown>) {
    assertInternal(key);
    return this.cash.authorizeCashOut(operation(body));
  }

  @Post('cash-in')
  @HttpCode(200)
  @ApiOperation({ summary: 'A cash-in reached the customer’s wallet: list it in their feed (internal)' })
  cashIn(@Headers('x-internal-key') key: string | undefined, @Body() body: Record<string, unknown>) {
    assertInternal(key);
    return this.cash.recordCashIn({ ...operation(body), entryId: uuid(body?.entryId, 'entryId') });
  }

  @Post(':id/complete')
  @HttpCode(200)
  @ApiOperation({ summary: 'The ledger moved: mark the cash-out completed (internal)' })
  complete(@Headers('x-internal-key') key: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() body: { entryId?: string }) {
    assertInternal(key);
    return this.cash.complete(id, uuid(body?.entryId, 'entryId'));
  }

  @Post(':id/fail')
  @HttpCode(200)
  @ApiOperation({ summary: 'It did not happen: stop counting it against the limits (internal)' })
  fail(@Headers('x-internal-key') key: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() body: { reason?: string }) {
    assertInternal(key);
    if (typeof body?.reason !== 'string' || body.reason.length < 1) throw new BadRequestException('reason is required');
    return this.cash.fail(id, body.reason);
  }
}
