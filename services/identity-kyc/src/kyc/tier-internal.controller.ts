import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  Inject,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { eq } from 'drizzle-orm';
import { Public, SkipThrottle } from '@finfusion/platform';
import { DB, type KycDb } from '../db/db.module.js';
import { users } from '../db/schema.js';
import { TIER_ORDER, type Tier } from './tier.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A user's current KYC tier, for sibling services acting **without a token**.
 *
 * ## Why this exists
 *
 * Tier normally arrives as a JWT claim, which works whenever a request is
 * driven by a person. It does not work for anything unattended — a scheduled
 * payment, an auto-pay rule, an accrual job — and those are exactly the paths
 * where limits matter most, because nobody is watching.
 *
 * M03 hit this and passed `tier: undefined` at run time, with a comment saying
 * the user "should be judged at the tier they hold now". `limitsFor(undefined)`
 * resolves to **tier0**, so the code did not do what the comment said: every
 * unattended run was judged at the most restrictive tier regardless of who
 * owned it. Conservative, and invisible — until M04's auto-pay, where a tier0
 * per-transaction ceiling of $200 would refuse most electricity bills and the
 * feature would simply appear not to work.
 *
 * So the lookup the comment assumed now exists.
 *
 * ## Why the answer is read live rather than stored on the instruction
 *
 * The alternative was to snapshot the tier onto the rule when it was created.
 * That is worse in the case that matters: a user downgraded after failed
 * re-verification would keep the limits of a tier they no longer hold, on a
 * standing instruction that keeps running. Reading live means a downgrade takes
 * effect on the next run, which is what a downgrade is for.
 *
 * Failing closed is the caller's job, and `KycClient` does: an unreachable KYC
 * service resolves to tier0, never to "unlimited".
 */
@ApiTags('internal')
@Controller('internal/kyc')
export class TierInternalController {
  constructor(@Inject(DB) private readonly handle: KycDb) {}

  @Public()
  @SkipThrottle()
  @Get('tier')
  @ApiOperation({ summary: "A user's current KYC tier (internal)" })
  @ApiQuery({ name: 'userId', description: 'User uuid' })
  async tier(@Query('userId') userId?: string, @Headers('x-internal-key') key?: string) {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
    if (!userId || !UUID.test(userId)) {
      throw new BadRequestException('userId must be a uuid');
    }

    const [row] = await this.handle.db
      .select({ tier: users.tier })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    // An unknown user, or one whose tier column has never been written, is
    // tier0 — not an error and not a blank. "We have no record of you being
    // verified" and "you are unverified" are the same answer for a limit check,
    // and returning null would push the decision to a caller that has less
    // information than this service does.
    const tier = (row?.tier ?? 'tier0');
    const known = (TIER_ORDER as readonly string[]).includes(tier);
    return { userId, tier: (known ? tier : 'tier0') as Tier };
  }
}
