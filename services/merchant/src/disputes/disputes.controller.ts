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
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Public, SkipThrottle, Throttle, type AuthUser } from '@finfusion/platform';
import type { EventEnvelope } from '@finfusion/events';
import { MerchantAccess } from '../access/merchant-access.service.js';
import { uid } from '../merchants/merchants.controller.js';
import { parseMode } from '../acquiring/common.js';
import type { HeaderSink } from '../invoicing/invoices.controller.js';
import { ApiKeyGuard, CurrentApiKey, RequiresApiPermission } from '../api-keys/api-key.guard.js';
import type { ApiPrincipal } from '../api-keys/api-keys.service.js';
import { loadMerchantEnv } from '../config/env.js';
import { internalKeyMatches } from '../crypto/secrets.js';
import { DisputesService, MAX_FILE_BYTES, type UploadedFile as EvidenceFile } from './disputes.service.js';
import { DecideDisputeDto, DisputeFileDto, DisputeMessageDto, OpenDisputeDto, TestDisputeDto } from './disputes.dto.js';

const MODE = { name: 'mode', required: false, enum: ['test', 'live'], description: 'Defaults to test' };
/** One byte over the limit, so the service — not multer — says how big a file may be. */
const UPLOAD = FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 4 } });
const FILE_BODY = {
  schema: {
    type: 'object',
    required: ['file'],
    properties: {
      file: { type: 'string', format: 'binary', description: 'PDF, PNG, JPEG or plain text, at most 4 MB' },
      description: { type: 'string', maxLength: 500 },
    },
  },
};

/**
 * The disputes resolution center in the portal (screen #26 Disputes, #27
 * Dispute detail). `disputes:read` to look — owner, admin, finance, support,
 * viewer; `disputes:respond` to answer — owner, admin, support. Answering is
 * deliberately allowed while suspended: a suspended business still has every
 * right to defend the money a dispute has frozen.
 */
@ApiTags('merchant-disputes')
@ApiBearerAuth()
@Controller('merchants/:merchantId')
export class DisputesPortalController {
  constructor(
    private readonly access: MerchantAccess,
    private readonly disputes: DisputesService,
  ) {}

  @Get('disputes')
  @ApiQuery(MODE)
  @ApiQuery({ name: 'state', required: false, enum: ['open', 'evidence', 'review', 'won', 'lost', 'withdrawn'] })
  @ApiQuery({ name: 'active', required: false, enum: ['true'], description: 'Only those still being decided' })
  @ApiOperation({ summary: 'Disputes, newest first' })
  async list(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Query('mode') mode?: string,
    @Query('state') state?: string,
    @Query('active') active?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'disputes:read');
    return this.disputes.list(merchantId, parseMode(mode), { state, active, limit, cursor });
  }

  @Get('disputes/summary')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Per currency: open and at risk, due within two days, won and lost in the last 90 days' })
  async summary(@CurrentUser() user: AuthUser | undefined, @Param('merchantId', ParseUUIDPipe) merchantId: string, @Query('mode') mode?: string) {
    await this.access.require(merchantId, uid(user), 'disputes:read');
    return this.disputes.summary(merchantId, parseMode(mode));
  }

  @Post('disputes/test')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Test mode: dispute one of your own test payments, as its customer would' })
  async openTest(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Body() dto: TestDisputeDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    const { merchant } = await this.access.require(merchantId, userId, 'developers:manage');
    return this.disputes.openTest(merchant, parseMode(mode), userId, { ...dto });
  }

  @Get('disputes/:disputeId')
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'One dispute: the payment, the frozen money, the thread, and what you can do next' })
  async get(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'disputes:read');
    return this.disputes.getForMerchant(merchantId, parseMode(mode), disputeId);
  }

  @Get('disputes/:disputeId/files/:itemId')
  @ApiQuery(MODE)
  @ApiProduces('application/pdf', 'image/png', 'image/jpeg', 'text/plain')
  @ApiOperation({ summary: 'An evidence file from the thread' })
  async file(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Res({ passthrough: true }) res: HeaderSink,
    @Query('mode') mode?: string,
  ) {
    await this.access.require(merchantId, uid(user), 'disputes:read');
    const d = await this.disputes.rowFor({ merchantId, mode: parseMode(mode) }, disputeId);
    return sendEvidence(res, await this.disputes.file(d, itemId));
  }

  @Post('disputes/:disputeId/messages')
  @HttpCode(201)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Reply in the thread; your first reply moves the dispute to evidence' })
  async message(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() dto: DisputeMessageDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'disputes:respond');
    const d = await this.disputes.rowFor({ merchantId, mode: parseMode(mode) }, disputeId);
    return this.disputes.forMerchant(await this.disputes.addMessage(d, { party: 'merchant', id: userId }, dto.message));
  }

  @Post('disputes/:disputeId/files')
  @HttpCode(201)
  @ApiQuery(MODE)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @UseInterceptors(UPLOAD)
  @ApiOperation({ summary: 'Add evidence: a receipt, a delivery note, a screenshot (PDF, PNG, JPEG or text, at most 4 MB)' })
  async upload(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @UploadedFile() file: EvidenceFile | undefined,
    @Body() dto: DisputeFileDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'disputes:respond');
    const d = await this.disputes.rowFor({ merchantId, mode: parseMode(mode) }, disputeId);
    return this.disputes.forMerchant(await this.disputes.addFile(d, { party: 'merchant', id: userId }, file, dto.description));
  }

  @Post('disputes/:disputeId/submit')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Submit your response for review; nothing more can be added after' })
  async submit(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'disputes:respond');
    const d = await this.disputes.rowFor({ merchantId, mode: parseMode(mode) }, disputeId);
    return this.disputes.forMerchant(await this.disputes.submit(d, userId));
  }

  @Post('disputes/:disputeId/accept')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Accept the dispute: the customer is repaid now and the dispute fee charged' })
  async accept(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'disputes:respond');
    const d = await this.disputes.rowFor({ merchantId, mode: parseMode(mode) }, disputeId);
    return this.disputes.forMerchant(await this.disputes.accept(d, userId));
  }

  @Post('disputes/:disputeId/test-decide')
  @HttpCode(200)
  @ApiQuery(MODE)
  @ApiOperation({ summary: 'Test mode: decide a test dispute as the reviewer would, to see both endings' })
  async testDecide(
    @CurrentUser() user: AuthUser | undefined,
    @Param('merchantId', ParseUUIDPipe) merchantId: string,
    @Param('disputeId', ParseUUIDPipe) disputeId: string,
    @Body() dto: DecideDisputeDto,
    @Query('mode') mode?: string,
  ) {
    const userId = uid(user);
    await this.access.require(merchantId, userId, 'developers:manage');
    // Only ever a test dispute: the mode is pinned, whatever the query says.
    parseMode(mode);
    const d = await this.disputes.rowFor({ merchantId, mode: 'test' }, disputeId);
    return this.disputes.forMerchant(await this.disputes.decide(d, dto.outcome, userId, dto.note));
  }
}

/**
 * The customer's side (`/api/v1/checkout/…`, signed in): the payments they made
 * to FinFusion businesses and what of each can still be disputed, opening a
 * dispute, and the thread from their side. Someone else's reads as not found.
 */
@ApiTags('checkout')
@ApiBearerAuth()
@Controller('checkout')
export class CustomerDisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Get('my-payments')
  @ApiOperation({ summary: 'Your payments to FinFusion businesses, newest first, with what can still be disputed' })
  async myPayments(@CurrentUser() user: AuthUser | undefined, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.disputes.myPayments(uid(user), { limit, cursor });
  }

  @Get('my-payments/:paymentId')
  @ApiOperation({ summary: 'One of your payments to a FinFusion business, with what can still be disputed and until when' })
  async myPayment(@CurrentUser() user: AuthUser | undefined, @Param('paymentId', ParseUUIDPipe) paymentId: string) {
    return this.disputes.myPayment(uid(user), paymentId);
  }

  @Post('my-payments/:paymentId/disputes')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Dispute a payment: the business’s money for it is frozen while it is decided' })
  async open(@CurrentUser() user: AuthUser | undefined, @Param('paymentId', ParseUUIDPipe) paymentId: string, @Body() dto: OpenDisputeDto) {
    return this.disputes.openByCustomer(uid(user), paymentId, { ...dto });
  }

  @Get('my-disputes')
  @ApiOperation({ summary: 'Your disputes, at every business, newest first' })
  async mine(@CurrentUser() user: AuthUser | undefined, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return this.disputes.mine(uid(user), { limit, cursor });
  }

  @Get('my-disputes/:id')
  @ApiOperation({ summary: 'One of your disputes, with the thread' })
  async get(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.disputes.forCustomer(await this.disputes.rowFor({ customerUserId: uid(user) }, id));
  }

  @Get('my-disputes/:id/files/:itemId')
  @ApiProduces('application/pdf', 'image/png', 'image/jpeg', 'text/plain')
  @ApiOperation({ summary: 'A file from your dispute’s thread' })
  async file(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Res({ passthrough: true }) res: HeaderSink,
  ) {
    const d = await this.disputes.rowFor({ customerUserId: uid(user) }, id);
    return sendEvidence(res, await this.disputes.file(d, itemId));
  }

  @Post('my-disputes/:id/messages')
  @HttpCode(201)
  @ApiOperation({ summary: 'Add a message to your dispute' })
  async message(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DisputeMessageDto) {
    const userId = uid(user);
    const d = await this.disputes.rowFor({ customerUserId: userId }, id);
    return this.disputes.forCustomer(await this.disputes.addMessage(d, { party: 'customer', id: userId }, dto.message));
  }

  @Post('my-disputes/:id/files')
  @HttpCode(201)
  @ApiConsumes('multipart/form-data')
  @ApiBody(FILE_BODY)
  @UseInterceptors(UPLOAD)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Add a file to your dispute (PDF, PNG, JPEG or text, at most 4 MB)' })
  async upload(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: EvidenceFile | undefined,
    @Body() dto: DisputeFileDto,
  ) {
    const userId = uid(user);
    const d = await this.disputes.rowFor({ customerUserId: userId }, id);
    return this.disputes.forCustomer(await this.disputes.addFile(d, { party: 'customer', id: userId }, file, dto.description));
  }

  @Post('my-disputes/:id/withdraw')
  @HttpCode(200)
  @ApiOperation({ summary: 'Withdraw your dispute: the payment stands and the business’s money is released' })
  async withdraw(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    const userId = uid(user);
    const d = await this.disputes.rowFor({ customerUserId: userId }, id);
    return this.disputes.forCustomer(await this.disputes.withdraw(d, userId));
  }
}

/**
 * The platform's reviewers (admin screen #27 Disputes queue). Until the admin
 * RBAC module (M13) gives the platform roles, a reviewer is whoever the
 * deployment lists in `PLATFORM_REVIEWER_IDS` (anyone signed in, in
 * development, as with admin KYC) — and never a party to the dispute in front
 * of them. The decision is recorded against the reviewer.
 */
@ApiTags('admin-disputes')
@ApiBearerAuth()
@Controller('admin/disputes')
export class AdminDisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Get()
  @ApiQuery({ name: 'state', required: false, enum: ['open', 'evidence', 'review', 'won', 'lost', 'withdrawn'], description: 'Defaults to review' })
  @ApiOperation({ summary: 'The queue: live disputes in a state — oldest first while being decided; review is what waits on a decision' })
  async queue(@CurrentUser() user: AuthUser | undefined, @Query('state') state?: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    await this.disputes.assertReviewer(uid(user), null);
    return this.disputes.adminQueue({ state, limit, cursor });
  }

  @Get(':id')
  @ApiOperation({ summary: 'One dispute, both sides of the thread, and the money' })
  async get(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string) {
    return this.disputes.forPlatform(await this.reviewable(user, id));
  }

  @Get(':id/files/:itemId')
  @ApiProduces('application/pdf', 'image/png', 'image/jpeg', 'text/plain')
  @ApiOperation({ summary: 'An evidence file from the thread' })
  async file(
    @CurrentUser() user: AuthUser | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Res({ passthrough: true }) res: HeaderSink,
  ) {
    return sendEvidence(res, await this.disputes.file(await this.reviewable(user, id), itemId));
  }

  @Post(':id/messages')
  @HttpCode(201)
  @ApiOperation({ summary: 'Ask either side something; both see it' })
  async message(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DisputeMessageDto) {
    const d = await this.reviewable(user, id);
    return this.disputes.forPlatform(await this.disputes.addMessage(d, { party: 'platform', id: uid(user) }, dto.message));
  }

  @Post(':id/decide')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decide: won (the payment stands) or lost (the customer is repaid and the fee charged)' })
  async decide(@CurrentUser() user: AuthUser | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideDisputeDto) {
    const d = await this.reviewable(user, id);
    return this.disputes.forPlatform(await this.disputes.decide(d, dto.outcome, uid(user), dto.note));
  }

  /** The dispute, once the caller is shown to be a reviewer who is not a party to it. */
  private async reviewable(user: AuthUser | undefined, id: string) {
    const userId = uid(user);
    await this.disputes.assertReviewer(userId, null);
    const d = await this.disputes.rowFor({}, id);
    await this.disputes.assertReviewer(userId, d);
    return d;
  }
}

/**
 * card-issuing's relay delivering a cardholder's chargeback against a purchase
 * at a FinFusion business (P6.8). Internal key; never routed by the gateway.
 */
@ApiTags('internal')
@Public()
@SkipThrottle()
@Controller('internal/disputes')
export class DisputesInternalController {
  private readonly env = loadMerchantEnv();

  constructor(private readonly disputes: DisputesService) {}

  @Post('card-chargebacks')
  @HttpCode(200)
  @ApiOperation({ summary: 'A card chargeback at a FinFusion business: open (or take over) its dispute and freeze the money (internal)' })
  async chargeback(@Headers('x-internal-key') key: string | undefined, @Body() envelope: EventEnvelope) {
    if (!internalKeyMatches(key, this.env.INTERNAL_API_KEY)) throw new UnauthorizedException('Invalid internal key');
    return this.disputes.intakeChargeback(envelope);
  }
}

/**
 * Disputes on the merchant server API (`disputes:read`): an integration can
 * mirror its disputes into its own support tooling, alongside the
 * `dispute.*` webhooks. Responding is the portal's — evidence is a person's.
 */
@ApiTags('merchant-api')
@ApiHeader({ name: 'X-FF-Key', required: true })
@ApiHeader({ name: 'X-FF-Timestamp', required: true })
@ApiHeader({ name: 'X-FF-Nonce', required: true })
@ApiHeader({ name: 'X-FF-Signature', required: true })
@Public()
@SkipThrottle()
@UseGuards(ApiKeyGuard)
@Controller('merchant-api')
export class DisputesApiController {
  constructor(private readonly disputes: DisputesService) {}

  @Get('disputes')
  @RequiresApiPermission('disputes:read')
  @ApiOperation({ summary: 'Disputes, newest first' })
  list(
    @CurrentApiKey() key: ApiPrincipal,
    @Query('state') state?: string,
    @Query('active') active?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.disputes.list(key.merchant.id, key.mode, { state, active, limit, cursor });
  }

  @Get('disputes/:id')
  @RequiresApiPermission('disputes:read')
  @ApiOperation({ summary: 'One dispute, with the thread' })
  get(@CurrentApiKey() key: ApiPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.disputes.getForMerchant(key.merchant.id, key.mode, id);
  }
}

/**
 * An evidence file, as an attachment: never rendered inline, so an uploaded
 * file can never run in this origin, whatever bytes it carries.
 */
function sendEvidence(res: HeaderSink, f: { body: Buffer; filename: string; contentType: string }): StreamableFile {
  res.set({
    'content-type': f.contentType,
    'content-disposition': `attachment; filename="${f.filename}"`,
    'content-length': String(f.body.length),
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
  });
  return new StreamableFile(f.body);
}
