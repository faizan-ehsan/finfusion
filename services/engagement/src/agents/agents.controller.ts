import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { DomainError, ErrorCode } from '@finfusion/dto';
import { AgentsService } from './agents.service.js';
import {
  AgentApplicationDto,
  AgentDecisionDto,
  AgentDocumentDto,
  AgentNoteDto,
  AgentSubmitDto,
  CashConfirmDto,
  CashOpDto,
  FloatTopUpDto,
  FloatTransferDto,
  InviteSubAgentDto,
  SettlementDto,
} from './agents.dto.js';
import { CashService } from './cash.service.js';
import { AgentReportsService } from './agent-reports.service.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { MAX_FILE_BYTES, uid, type UploadedFile as Upload } from '../common/query.js';

const UPLOAD = FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 2 } });
const FILE_BODY = {
  schema: {
    type: 'object',
    required: ['file', 'kind'],
    properties: {
      file: { type: 'string', format: 'binary' },
      kind: { type: 'string', enum: ['cnic_front', 'cnic_back', 'shop_photo'] },
    },
  },
};
const IDEMPOTENCY = { name: 'Idempotency-Key', required: true, description: 'Doc 12 §2: required on every money-moving POST' };

export interface HeaderSink {
  set(headers: Record<string, string>): unknown;
}

/**
 * The agent's own routes (agent app/portal #1–#16): applying, the float and
 * the network (P7.1); cash at the counter, commission, settlement and reports
 * (P7.2). Every route acts on the signed-in person's own agent
 * account — there is no agent id in these paths to tamper with.
 */
@ApiTags('agents')
@ApiBearerAuth()
@Controller('agents')
export class AgentsController {
  constructor(
    private readonly agents: AgentsService,
    private readonly idempotency: IdempotencyService,
    private readonly cash: CashService,
    private readonly reports: AgentReportsService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'Your agent account or application, its documents and (once approved) its float and commission' })
  me(@CurrentUser() user: AuthUser | undefined) {
    return this.agents.me(uid(user), user?.tier);
  }

  @Post('onboard')
  @HttpCode(200)
  @ApiOperation({ summary: 'Start or edit your application to become an agent (agent #1)' })
  onboard(@CurrentUser() user: AuthUser | undefined, @Body() dto: AgentApplicationDto) {
    return this.agents.saveApplication(uid(user), { ...dto });
  }

  @Post('onboard/documents')
  @HttpCode(201)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @UseInterceptors(UPLOAD)
  @ApiOperation({ summary: 'Send one of your papers: CNIC front, CNIC back, a photo of the shop (PDF, PNG or JPEG, at most 4 MB)' })
  document(@CurrentUser() user: AuthUser | undefined, @UploadedFile() file: Upload | undefined, @Body() dto: AgentDocumentDto) {
    return this.agents.addDocument(uid(user), dto.kind, file);
  }

  @Get('onboard/documents/:documentId')
  @ApiOperation({ summary: 'One of your papers, as an attachment' })
  async ownDocument(
    @CurrentUser() user: AuthUser | undefined,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Res({ passthrough: true }) res: HeaderSink,
  ) {
    const me = await this.agents.rowOfOwner(uid(user));
    if (!me) throw new DomainError(ErrorCode.NOT_FOUND, 'Document not found');
    return sendFile(res, await this.agents.documentFile(me.id, documentId));
  }

  @Post('onboard/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send your application to a reviewer — details, all three papers and the agreement' })
  submit(@CurrentUser() user: AuthUser | undefined, @Body() dto: AgentSubmitDto) {
    return this.agents.submit(uid(user), user?.tier, dto.agreementAccepted);
  }

  @Post('onboard/decline')
  @HttpCode(200)
  @ApiOperation({ summary: "Decline a super-agent's invitation" })
  decline(@CurrentUser() user: AuthUser | undefined) {
    return this.agents.declineInvitation(uid(user));
  }

  @Post('float/topup')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Top up your float from your own PKR wallet (S33; step-up)' })
  async topUp(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: FloatTopUpDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'agents.float.topup' }, idem, dto, () => this.agents.topUp(userId, user?.stepUp === true, dto.amount), {
      required: true,
    });
  }

  // --- Cash at the counter (P7.2, agent #4, #5) ---------------------------------

  @Get('customers/lookup')
  @ApiQuery({ name: 'customer', required: true, description: "The customer's phone, @tag or email" })
  @ApiOperation({ summary: 'Look a customer up before serving them: a masked name, and whether they can be served' })
  lookup(@CurrentUser() user: AuthUser | undefined, @Query('customer') customer?: string) {
    return this.cash.lookup(uid(user), customer);
  }

  @Post('cashin')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Start a cash-in: the customer is sent a one-time code to read to you (S31; agent #4)' })
  cashIn(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: CashOpDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'agents.cashin' }, idem, dto, () => this.cash.start(userId, 'cash_in', dto), { required: true });
  }

  @Post('cashout')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Start a cash-out: the customer is sent a one-time code to read to you (S32; agent #5)' })
  cashOut(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: CashOpDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'agents.cashout' }, idem, dto, () => this.cash.start(userId, 'cash_out', dto), { required: true });
  }

  @Get('cash/:txId')
  @ApiOperation({ summary: 'One cash operation — waiting for the code, posted (the receipt), or how it ended' })
  cashOne(@CurrentUser() user: AuthUser | undefined, @Param('txId', ParseUUIDPipe) txId: string) {
    return this.cash.one(uid(user), txId);
  }

  @Post('cash/:txId/confirm')
  @HttpCode(200)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: "Enter the customer's code: the money moves (five tries, five minutes)" })
  confirm(
    @CurrentUser() user: AuthUser | undefined,
    @Param('txId', ParseUUIDPipe) txId: string,
    @Headers('idempotency-key') idem: string | undefined,
    @Body() dto: CashConfirmDto,
  ) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'agents.cash.confirm' }, idem, { ...dto, txId }, () => this.cash.confirm(userId, txId, dto.code), {
      required: true,
    });
  }

  @Post('cash/:txId/resend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send the customer a fresh code (the old one stops working; three codes at most)' })
  resend(@CurrentUser() user: AuthUser | undefined, @Param('txId', ParseUUIDPipe) txId: string) {
    return this.cash.resend(uid(user), txId);
  }

  @Post('cash/:txId/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel an operation still waiting for its code' })
  cancel(@CurrentUser() user: AuthUser | undefined, @Param('txId', ParseUUIDPipe) txId: string) {
    return this.cash.cancel(uid(user), txId);
  }

  // --- The agent's business (agent #2, #7, #8, #9, #12) ---------------------------

  @Get('dashboard')
  @ApiOperation({ summary: "Float, today's cash-in/out and commission, and alerts (agent #2)" })
  dashboard(@CurrentUser() user: AuthUser | undefined) {
    return this.reports.dashboard(uid(user));
  }

  @Get('commissions')
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: 'Commission earned, newest first, with a breakdown and a 30-day projection (agent #7)' })
  commissions(@CurrentUser() user: AuthUser | undefined, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.reports.commissions(uid(user), { limit, cursor });
  }

  @Get('customers')
  @ApiQuery({ name: 'limit', required: false })
  @ApiOperation({ summary: 'Customers you have served, most recent first (agent #8)' })
  customers(@CurrentUser() user: AuthUser | undefined, @Query('limit') limit?: string) {
    return this.reports.customers(uid(user), { limit });
  }

  @Get('reports')
  @ApiQuery({ name: 'days', required: false, description: '1–90, default 30' })
  @ApiOperation({ summary: 'Day-by-day cash-in, cash-out and commission (agent #12)' })
  reportsSeries(@CurrentUser() user: AuthUser | undefined, @Query('days') days?: string) {
    return this.reports.reports(uid(user), { days });
  }

  @Get('transactions/export')
  @ApiOperation({ summary: 'Every operation as CSV (agent #12 export)' })
  async exportCsv(@CurrentUser() user: AuthUser | undefined, @Res({ passthrough: true }) res: HeaderSink) {
    const csv = await this.reports.exportCsv(uid(user));
    res.set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="agent-transactions.csv"', 'cache-control': 'private, no-store' });
    return csv;
  }

  @Get('settlement')
  @ApiQuery({ name: 'from', required: false, description: 'ISO date; defaults to your last settlement' })
  @ApiQuery({ name: 'to', required: false })
  @ApiOperation({ summary: 'Settlement report and reconciliation: float and commission from your operations vs the ledger (agent #9)' })
  settlement(@CurrentUser() user: AuthUser | undefined, @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.settlement(uid(user), { from, to });
  }

  @Post('settlement')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Settle: all commission (and any float you return) to your own wallet (S35; step-up)' })
  settle(@CurrentUser() user: AuthUser | undefined, @Headers('idempotency-key') idem: string | undefined, @Body() dto: SettlementDto) {
    const userId = uid(user);
    return this.idempotency.run({ userId, route: 'agents.settlement' }, idem, dto, () => this.cash.settle(userId, user?.stepUp === true, dto), {
      required: true,
    });
  }

  @Get('transactions')
  @ApiQuery({ name: 'kind', required: false, description: 'Comma-separated: float_topup, float_distribute, float_recall, cash_in, cash_out, settlement' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: 'Your money operations, newest first (agent #6)' })
  transactions(
    @CurrentUser() user: AuthUser | undefined,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.agents.transactions(uid(user), { kind, status, limit, cursor });
  }

  @Get('network')
  @ApiOperation({ summary: 'Your sub-agents, with their float and commission (super-agent, agent #10)' })
  network(@CurrentUser() user: AuthUser | undefined) {
    return this.agents.network(uid(user));
  }

  @Post('network/invite')
  @HttpCode(201)
  @ApiOperation({ summary: 'Invite someone to join your network as a sub-agent (super-agent)' })
  invite(@CurrentUser() user: AuthUser | undefined, @Body() dto: InviteSubAgentDto) {
    return this.agents.invite(uid(user), dto.handle);
  }

  @Post('network/:subAgentId/float')
  @HttpCode(201)
  @ApiHeader(IDEMPOTENCY)
  @ApiOperation({ summary: 'Give float to a sub-agent, or recall it (S34; super-agent, step-up, agent #11)' })
  async transfer(
    @CurrentUser() user: AuthUser | undefined,
    @Param('subAgentId', ParseUUIDPipe) subAgentId: string,
    @Headers('idempotency-key') idem: string | undefined,
    @Body() dto: FloatTransferDto,
  ) {
    const userId = uid(user);
    return this.idempotency.run(
      { userId, route: 'agents.network.float' },
      idem,
      { ...dto, subAgentId },
      () => this.agents.transferFloat(userId, user?.stepUp === true, subAgentId, dto),
      { required: true },
    );
  }

  @Get('network/:subAgentId/transactions')
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: "One sub-agent's money operations (super-agent)" })
  async subAgentTransactions(
    @CurrentUser() user: AuthUser | undefined,
    @Param('subAgentId', ParseUUIDPipe) subAgentId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const net = await this.agents.network(uid(user));
    if (!net.data.some((s) => s.id === subAgentId)) throw new DomainError(ErrorCode.NOT_FOUND, 'Agent not found');
    return this.agents.transactionsOf(subAgentId, { limit, cursor });
  }
}

/**
 * The platform's reviewers (admin #50 Agent network, #51 Agent detail). Until
 * the admin RBAC module (M13), a reviewer is whoever `PLATFORM_REVIEWER_IDS`
 * lists — and never the applicant or the applicant's own super-agent.
 */
@ApiTags('admin-agents')
@ApiBearerAuth()
@Controller('admin/agents')
export class AdminAgentsController {
  constructor(
    private readonly agents: AgentsService,
    private readonly reports: AgentReportsService,
  ) {}

  @Get()
  @ApiQuery({ name: 'status', required: false, enum: ['invited', 'draft', 'pending', 'approved', 'rejected', 'suspended'], description: 'Defaults to pending — the queue, oldest first' })
  @ApiQuery({ name: 'kind', required: false, enum: ['agent', 'super_agent'] })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: 'Agents by status; pending is the review queue' })
  async list(
    @CurrentUser() user: AuthUser | undefined,
    @Query('status') status?: string,
    @Query('kind') kind?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.agents.assertReviewer(uid(user), null);
    return this.agents.adminList({ status, kind, limit, cursor });
  }

  @Get(':agentId')
  @ApiOperation({ summary: 'One agent: the application, papers, float and commission, network, recent operations' })
  async detail(@CurrentUser() user: AuthUser | undefined, @Param('agentId', ParseUUIDPipe) agentId: string) {
    await this.agents.assertReviewer(uid(user), null);
    return this.agents.adminDetail(agentId);
  }

  @Get(':agentId/transactions')
  @ApiQuery({ name: 'kind', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ summary: "An agent's money operations (the float ledger, admin #51)" })
  async transactions(
    @CurrentUser() user: AuthUser | undefined,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @Query('kind') kind?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.agents.assertReviewer(uid(user), null);
    await this.agents.rowById(agentId);
    return this.agents.transactionsOf(agentId, { kind, limit, cursor });
  }

  @Get(':agentId/settlement')
  @ApiOperation({ summary: "An agent's settlement report and reconciliation (admin #51)" })
  async settlement(@CurrentUser() user: AuthUser | undefined, @Param('agentId', ParseUUIDPipe) agentId: string) {
    await this.agents.assertReviewer(uid(user), null);
    return this.reports.settlementOf(await this.agents.rowById(agentId), {});
  }

  @Get(':agentId/documents/:documentId')
  @ApiOperation({ summary: "An applicant's paper, as an attachment" })
  async document(
    @CurrentUser() user: AuthUser | undefined,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Res({ passthrough: true }) res: HeaderSink,
  ) {
    await this.agents.assertReviewer(uid(user), await this.agents.rowById(agentId));
    return sendFile(res, await this.agents.documentFile(agentId, documentId));
  }

  @Post(':agentId/decide')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve (as an agent or a super-agent) or reject an application' })
  decide(@CurrentUser() user: AuthUser | undefined, @Param('agentId', ParseUUIDPipe) agentId: string, @Body() dto: AgentDecisionDto) {
    return this.agents.decide(uid(user), agentId, { ...dto });
  }

  @Post(':agentId/suspend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Suspend an agent: they keep their money and cannot move it' })
  suspend(@CurrentUser() user: AuthUser | undefined, @Param('agentId', ParseUUIDPipe) agentId: string, @Body() dto: AgentNoteDto) {
    return this.agents.setSuspended(uid(user), agentId, true, dto.note);
  }

  @Post(':agentId/reinstate')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reinstate a suspended agent' })
  reinstate(@CurrentUser() user: AuthUser | undefined, @Param('agentId', ParseUUIDPipe) agentId: string, @Body() dto: AgentNoteDto) {
    return this.agents.setSuspended(uid(user), agentId, false, dto.note);
  }
}

/** A document as an attachment: never rendered inline, so an upload can never run in this origin. */
function sendFile(res: HeaderSink, f: { body: Buffer; filename: string; contentType: string }): StreamableFile {
  res.set({
    'content-type': f.contentType,
    'content-disposition': `attachment; filename="${f.filename}"`,
    'content-length': String(f.body.length),
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
  });
  return new StreamableFile(f.body);
}
