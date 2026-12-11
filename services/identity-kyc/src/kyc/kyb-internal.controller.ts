import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, SkipThrottle } from '@finfusion/platform';
import { KycService } from './kyc.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Business verification for merchants (M06), for the merchant service only.
 *
 * ## Why internal rather than the public `/kyc/cases` routes
 *
 * The public routes answer "is *this user* verified?" and act on the caller's
 * own cases. KYB answers "is *this business* verified?", and who may act for a
 * business is a merchant-team question — an admin can upload the certificate of
 * incorporation for a shop they do not own. That rule lives in the merchant
 * service, next to the team table, and this service trusts it through the
 * internal key rather than re-implementing it.
 *
 * The case still belongs to the **owner's** user id, which the merchant service
 * supplies. `ownedCase()` checks it on every call, so a merchant service bug
 * cannot attach documents to another user's case.
 *
 * Not routed by the gateway: it has no `/internal` prefix, by design.
 */
@ApiTags('internal')
@Controller('internal/kyb')
export class KybInternalController {
  constructor(private readonly kyc: KycService) {}

  @Public()
  @SkipThrottle()
  @Post('cases')
  @HttpCode(200)
  @ApiOperation({ summary: "A merchant's open KYB case, or a new draft (internal)" })
  open(
    @Headers('x-internal-key') key: string | undefined,
    @Body() body: { ownerUserId?: string; merchantId?: string; businessName?: string },
  ) {
    this.assertInternal(key);
    const owner = this.uuid(body?.ownerUserId, 'ownerUserId');
    const merchant = this.uuid(body?.merchantId, 'merchantId');
    const name = typeof body?.businessName === 'string' ? body.businessName.trim() : '';
    if (name.length < 1 || name.length > 120) {
      throw new BadRequestException('businessName must be 1–120 characters');
    }
    return this.kyc.merchantCase(owner, merchant, name);
  }

  @Public()
  @SkipThrottle()
  @Get('cases/:id')
  @ApiOperation({ summary: 'A KYB case with its current documents (internal)' })
  view(@Headers('x-internal-key') key: string | undefined, @Param('id', ParseUUIDPipe) id: string) {
    this.assertInternal(key);
    return this.kyc.caseView(id);
  }

  @Public()
  @SkipThrottle()
  @Post('cases/:id/documents')
  @HttpCode(200)
  @ApiOperation({ summary: 'Attach a business document to a KYB case (internal)' })
  document(
    @Headers('x-internal-key') key: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { ownerUserId?: string; docType?: string; storageKey?: string },
  ) {
    this.assertInternal(key);
    const owner = this.uuid(body?.ownerUserId, 'ownerUserId');
    const docType = typeof body?.docType === 'string' ? body.docType : '';
    const storageKey = typeof body?.storageKey === 'string' ? body.storageKey : '';
    if (storageKey.length < 3 || storageKey.length > 256) {
      throw new BadRequestException('storageKey must be 3–256 characters');
    }
    return this.kyc.addMerchantDocument(owner, id, docType, storageKey);
  }

  @Public()
  @SkipThrottle()
  @Post('cases/:id/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Submit a KYB case for review (internal)' })
  submit(
    @Headers('x-internal-key') key: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { ownerUserId?: string },
  ) {
    this.assertInternal(key);
    return this.kyc.submitMerchantCase(this.uuid(body?.ownerUserId, 'ownerUserId'), id);
  }

  private uuid(value: unknown, name: string): string {
    if (typeof value !== 'string' || !UUID.test(value)) {
      throw new BadRequestException(`${name} must be a uuid`);
    }
    return value;
  }

  private assertInternal(key: string | undefined): void {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
  }
}
