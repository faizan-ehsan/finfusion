import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, type AuthUser } from '@finfusion/platform';
import { AuthorizationsService } from '../authorizations/authorizations.service.js';
import { IdempotencyService } from './idempotency.service.js';
import { SimulatorEnabledGuard } from './simulator.guard.js';
import {
  AuthorizeDto,
  CaptureDto,
  ChargebackDto,
  RefundDto,
  ThreeDsChallengeDto,
  ThreeDsVerifyDto,
  VoidDto,
} from '../cards/cards.dto.js';

/**
 * The simulated card network — `CardNetworkGateway` in P05 §Outputs.
 *
 * ## Why this lives inside card-issuing rather than beside it
 *
 * M05 §9 says "add card-issuing + card-network-sim", which reads like two
 * deployables. It is one, and the reason is the vault.
 *
 * A separate network service would need to resolve a token to a card, which
 * means either sharing the card database — two services owning one schema, the
 * thing this codebase has avoided everywhere else — or handing tokens and card
 * state across a boundary that exists only in the simulation. The Shared Context
 * Block asks for "simulation gateways behind ports/adapters — swap-ready for
 * licensed rails", and that is what this is: an inbound adapter with its own
 * route prefix and its own DTOs, which a real network integration would replace
 * wholesale without touching the issuing logic underneath.
 *
 * Recorded in ADR-013 rather than left as a comment, because "we merged two
 * services the roadmap listed separately" is exactly the kind of decision that
 * looks like an oversight three phases later.
 *
 * ## These routes are authenticated
 *
 * A real network authenticates with mutual TLS and a scheme certificate. Here
 * the caller is the demo — the web app's own 3DS screen, or the acceptance
 * walk — so it carries the cardholder's token. That is *not* how a network
 * works, and the asymmetry is deliberate: the alternative is an unauthenticated
 * endpoint that can move money against any card given a token, which is a worse
 * simulation of a card network than an authenticated one.
 *
 * ## …and, since P5.10, scoped and idempotent
 *
 * Authenticated was not enough. Each handler checked that *someone* was signed
 * in and then acted on the id it was given, so any user could capture, void,
 * refund or dispute another user's transactions. The caller now travels into the
 * service as a required argument, and a stranger's id reads as a missing one.
 *
 * And every route here moves money, so every route takes an `Idempotency-Key`,
 * required — see `IdempotencyService` for why a retry used to move money twice.
 */
const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description:
    'Required. A retry with the same key and body returns the original answer instead of moving money again.',
};

@ApiTags('card-network')
@ApiBearerAuth()
@ApiHeader(IDEMPOTENCY_HEADER)
@UseGuards(SimulatorEnabledGuard)
@Controller('card-network')
export class NetworkController {
  constructor(
    private readonly auth: AuthorizationsService,
    private readonly idem: IdempotencyService,
  ) {}

  private uid(user: AuthUser | undefined): string {
    if (!user?.sub) throw new UnauthorizedException();
    return user.sub;
  }

  @Post('authorize')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Ask for an authorization',
    description:
      'Returns 402 when the card cannot pay and 403 when a control the cardholder set refuses it.',
  })
  authorize(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: AuthorizeDto,
    @Headers('idempotency-key') key?: string,
  ) {
    const caller = this.uid(user);
    return this.idem.run(caller, 'authorize', key, dto, () =>
      this.auth.authorize(
        {
          token: dto.token,
          merchantId: dto.merchantId,
          amount: dto.amount,
          asset: dto.asset,
          channel: dto.channel,
        },
        caller,
      ),
    );
  }

  @Post('capture')
  @HttpCode(200)
  @ApiOperation({ summary: 'Capture all or part of an authorization' })
  capture(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: CaptureDto,
    @Headers('idempotency-key') key?: string,
  ) {
    const caller = this.uid(user);
    return this.idem.run(caller, 'capture', key, dto, () =>
      this.auth.capture(dto.authorizationId, dto.amount, caller),
    );
  }

  @Post('void')
  @HttpCode(200)
  @ApiOperation({ summary: 'Release whatever is still held' })
  voidAuth(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: VoidDto,
    @Headers('idempotency-key') key?: string,
  ) {
    const caller = this.uid(user);
    return this.idem.run(caller, 'void', key, dto, () =>
      this.auth.void(dto.authorizationId, caller),
    );
  }

  @Post('refund')
  @HttpCode(200)
  @ApiOperation({ summary: 'Return money the merchant captured' })
  refund(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: RefundDto,
    @Headers('idempotency-key') key?: string,
  ) {
    const caller = this.uid(user);
    return this.idem.run(caller, 'refund', key, dto, () =>
      this.auth.refund(dto.captureId, dto.amount, dto.reason, caller),
    );
  }

  @Post('chargeback')
  @HttpCode(200)
  @ApiOperation({ summary: 'Open a dispute and reverse the capture' })
  chargeback(
    @CurrentUser() user: AuthUser | undefined,
    @Body() dto: ChargebackDto,
    @Headers('idempotency-key') key?: string,
  ) {
    const caller = this.uid(user);
    return this.idem.run(caller, 'chargeback', key, dto, () =>
      this.auth.chargeback(dto.captureId, dto.amount, dto.reasonCode, dto.reason, caller),
    );
  }
}

/**
 * 3-D Secure, on its own prefix because P05 §API puts it there (`POST
 * /3ds/challenge|verify`) and because it is the one part of this flow the
 * *cardholder* talks to directly rather than the merchant.
 */
@ApiTags('3ds')
@ApiBearerAuth()
@Controller('3ds')
export class ThreeDsController {
  constructor(private readonly auth: AuthorizationsService) {}

  @Post('challenge')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Send a new code for a purchase waiting on 3-D Secure',
    description:
      'Supersedes the live challenge, so only the newest code can approve the purchase. ' +
      'At most three codes per purchase (429 after that); a challenge that has already ' +
      'run out closes the purchase instead (409).',
  })
  challenge(@CurrentUser() user: AuthUser | undefined, @Body() dto: ThreeDsChallengeDto) {
    if (!user?.sub) throw new UnauthorizedException();
    return this.auth.reissueChallenge(dto.authorizationId, user.sub);
  }

  @Post('verify')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Answer a 3-D Secure challenge — approve with the code, or deny',
    description:
      '`decision: "deny"` needs no code and declines the purchase as `cardholder_declined`.',
  })
  verify(@CurrentUser() user: AuthUser | undefined, @Body() dto: ThreeDsVerifyDto) {
    if (!user?.sub) throw new UnauthorizedException();
    if (dto.decision === 'deny') return this.auth.denyThreeDs(dto.challengeId, user.sub);
    // `code` is validated present whenever the decision is approve.
    return this.auth.verifyThreeDs(dto.challengeId, dto.code!, user.sub);
  }
}
