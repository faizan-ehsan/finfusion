import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  Public,
  CurrentUser,
  SkipThrottle,
  Throttle,
  type AuthUser,
} from '@finfusion/platform';
import { ProfileService } from './profile.service.js';
import { wholeList } from '@finfusion/dto';
import {
  UpdateProfileDto,
  CreateBusinessDto,
  SetTagDto,
  AddMemberDto,
  AddContactDto,
  UpdateContactDto,
} from './profile.dto.js';

@ApiTags('profile')
@ApiBearerAuth()
@Controller()
export class ProfileController {
  constructor(private readonly profiles: ProfileService) {}

  /**
   * The current user's profiles, and their `@tag`.
   *
   * The tag is included because there was previously **no way to read your own**
   * — it could be set, checked for availability, and resolved for *other*
   * people, but never fetched back. `/receive`, which exists to show a person
   * their own @tag, IBAN and QR code, asked this endpoint for `tag` and always
   * got undefined, so it told every user to go and choose a tag they already
   * had. It belongs here rather than on a route of its own: this is already the
   * "who am I" call, and a second round trip for one string is not worth it.
   */
  @Get('profile')
  @ApiOperation({ summary: 'Get the current user profiles and @tag (ensures a default exists)' })
  async me(@CurrentUser() user: AuthUser) {
    await this.profiles.ensureDefault(user.sub, 'FinFusion User');
    const [data, tags] = await Promise.all([
      this.profiles.list(user.sub),
      this.profiles.tags([user.sub]),
    ]);
    /*
     * `wholeList` plus the tag alongside it.
     *
     * The extra key is deliberate and predates the envelope sweep — this is
     * already the "who am I" call, and a second round trip for one string is
     * not worth it. Doc 12 §4 requires `{ data, meta }`; it does not forbid a
     * sibling field, and spreading the page keeps the list half conformant
     * while the tag stays where every client already looks for it.
     *
     * Missed by the sweep's pattern because the return has a second key. Found
     * by `verify-api-standards.js` once it checked every list instead of four
     * — which is the argument for widening it.
     */
    return { ...wholeList(data), tag: tags[user.sub] ?? null };
  }

  @Patch('profile/:id')
  @ApiOperation({ summary: 'Update a profile' })
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: UpdateProfileDto) {
    return this.profiles.update(user.sub, id, dto);
  }

  @Post('profile/business')
  @ApiOperation({ summary: 'Create a business profile' })
  business(@CurrentUser() user: AuthUser, @Body() dto: CreateBusinessDto) {
    return this.profiles.createBusiness(user.sub, dto.displayName, dto.legalName);
  }

  @Get('profile/:id/members')
  @ApiOperation({ summary: 'List business team members' })
  async members(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    // `{ data, meta }` (doc 12 §4) — a bare array until the Phase 0–7 audit,
    // which no gate had looked at because no screen called it yet.
    return wholeList(await this.profiles.listMembers(user.sub, id));
  }

  @Post('profile/:id/members')
  @ApiOperation({ summary: 'Add a team member to a business profile (answers the team)' })
  async addMember(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: AddMemberDto) {
    return wholeList(await this.profiles.addMember(user.sub, id, dto.memberUserId, dto.role));
  }

  // --- @tag ---
  @Public()
  @Get('profile/tag/:tag/availability')
  @ApiOperation({ summary: 'Check whether an @tag is available' })
  async tagAvailability(@Param('tag') tag: string) {
    return { available: await this.profiles.tagAvailable(tag.toLowerCase()) };
  }

  @Put('profile/tag')
  @ApiOperation({ summary: 'Claim an @tag for the current user' })
  setTag(@CurrentUser() user: AuthUser, @Body() dto: SetTagDto) {
    return this.profiles.setTag(user.sub, dto.tag);
  }

  /**
   * Recipient resolution / title fetch (M03 §1).
   *
   * Authenticated *and* throttled well below the service default: an
   * unthrottled lookup that accepts a phone number is a directory-enumeration
   * tool, so the limit is what a person picking a payee could plausibly need,
   * not what a script would want.
   */
  @Get('profile/resolve')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Resolve an @tag, email or phone to a payable recipient' })
  @ApiQuery({ name: 'handle', example: '@ayesha', description: '@tag, email address or phone' })
  resolve(@Query('handle') handle?: string) {
    if (!handle) throw new BadRequestException('handle query parameter is required');
    return this.profiles.resolveRecipient(handle);
  }

  /**
   * Same resolution, for sibling services (payments) rather than end users.
   * Guarded by the shared internal key instead of a bearer token because the
   * payments service acts on its own behalf here, and unthrottled because the
   * caller is trusted infrastructure with its own limits.
   */
  @Public()
  @Get('internal/profile/resolve')
  @SkipThrottle()
  @ApiOperation({ summary: 'Resolve a handle (internal, service-to-service)' })
  resolveInternal(@Query('handle') handle?: string, @Headers('x-internal-key') key?: string) {
    this.assertInternal(key);
    if (!handle) throw new BadRequestException('handle query parameter is required');
    return this.profiles.resolveRecipient(handle);
  }

  /**
   * The same resolution for many handles at once — payout validation (M04).
   *
   * `POST` for a read, deliberately. Ten thousand handles do not fit in a query
   * string, and putting them there would also write every recipient in somebody's
   * payroll file into an access log.
   *
   * Internal-only and capped. The single-handle version is throttled because it
   * is a lookup oracle one handle at a time; this is a far better oracle, so it
   * is never routed publicly — the gateway has no prefix for it.
   */
  @Public()
  @Post('internal/profile/resolve-many')
  @HttpCode(200)
  @SkipThrottle()
  @ApiOperation({ summary: 'Resolve many handles at once (internal)' })
  async resolveMany(
    @Body() body: { handles?: unknown },
    @Headers('x-internal-key') key?: string,
  ) {
    this.assertInternal(key);
    const handles = Array.isArray(body?.handles) ? body.handles : null;
    if (!handles?.length) throw new BadRequestException('handles must be a non-empty array');
    if (handles.length > 10_000) throw new BadRequestException('at most 10000 handles per request');
    const strings = handles.filter((h): h is string => typeof h === 'string' && h.length > 0);
    /*
     * `{ data }` with no `meta`, and unlike every other list route in this repo
     * that is correct rather than an oversight.
     *
     * Doc 12 §4's envelope is for **lists** — an ordered collection a client
     * might page through. This returns a *map*, keyed by the handle that was
     * asked for, because the caller needs to know which answer belongs to which
     * question and array position would be a fragile way to say so. `hasMore`
     * and `nextCursor` have no meaning over a keyed lookup: the caller supplied
     * the keys, so it already knows exactly how many there are.
     *
     * Found when a repo-wide sweep tried to wrap it and the compiler refused —
     * `wholeList<T>(rows: T[])` will not take a `Record`. That refusal is the
     * distinction being made here, enforced rather than remembered.
     */
    return { data: await this.profiles.resolveMany(strings) };
  }

  /** Reverse lookup for user-facing copy elsewhere (payment notifications). */
  @Public()
  @Get('internal/profile/display-names')
  @SkipThrottle()
  @ApiOperation({ summary: 'Display names for a set of user ids (internal)' })
  @ApiQuery({ name: 'ids', example: 'uuid-a,uuid-b', description: 'Comma-separated user ids' })
  async displayNames(@Query('ids') ids?: string, @Headers('x-internal-key') key?: string) {
    this.assertInternal(key);
    const list = (ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0) throw new BadRequestException('ids query parameter is required');
    if (list.length > 100) throw new BadRequestException('at most 100 ids per request');
    // A map keyed by user id, not a list — see `resolveMany` above.
    return { data: await this.profiles.displayNames(list) };
  }

  /** Addressing, as opposed to naming — see `ProfileService.tags`. */
  @Public()
  @Get('internal/profile/tags')
  @SkipThrottle()
  @ApiOperation({ summary: '@tags for a set of user ids (internal)' })
  @ApiQuery({ name: 'ids', example: 'uuid-a,uuid-b', description: 'Comma-separated user ids' })
  async tags(@Query('ids') ids?: string, @Headers('x-internal-key') key?: string) {
    this.assertInternal(key);
    const list = (ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0) throw new BadRequestException('ids query parameter is required');
    if (list.length > 100) throw new BadRequestException('at most 100 ids per request');
    // A map keyed by user id, not a list — see `resolveMany` above.
    return { data: await this.profiles.tags(list) };
  }

  /**
   * A user's starred contacts, for the payments service's recipient picker.
   *
   * The address book stays here rather than being copied into payments: a
   * second copy is one sync failure away from offering a stale contact, and the
   * consequence of paying a stale contact is not recoverable.
   */
  @Public()
  @Get('internal/contacts')
  @SkipThrottle()
  @ApiOperation({ summary: 'A user contacts, optionally only favourites (internal)' })
  @ApiQuery({ name: 'userId', required: true })
  @ApiQuery({ name: 'favorite', required: false, example: 'true' })
  async contactsInternal(
    @Query('userId') userId?: string,
    @Query('favorite') favorite?: string,
    @Headers('x-internal-key') key?: string,
  ) {
    this.assertInternal(key);
    if (!userId) throw new BadRequestException('userId query parameter is required');
    const all = await this.profiles.listContacts(userId);
    const data = favorite === 'true' ? all.filter((c) => c.favorite) : all;
    return { data };
  }

  private assertInternal(key: string | undefined): void {
    const expected = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
    if (key !== expected) throw new UnauthorizedException('Invalid internal key');
  }

  // --- contacts ---
  @Get('contacts')
  @ApiOperation({ summary: 'List contacts' })
  async contacts(@CurrentUser() user: AuthUser) {
    return wholeList(await this.profiles.listContacts(user.sub));
  }

  @Post('contacts')
  @ApiOperation({ summary: 'Add a contact' })
  addContact(@CurrentUser() user: AuthUser, @Body() dto: AddContactDto) {
    return this.profiles.addContact(user.sub, dto);
  }

  @Patch('contacts/:id')
  @ApiOperation({ summary: 'Edit a contact — rename, or star/unstar it' })
  updateContact(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateContactDto,
  ) {
    return this.profiles.updateContact(user.sub, id, dto);
  }

  @Delete('contacts/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a contact' })
  async removeContact(@CurrentUser() user: AuthUser, @Param('id') id: string): Promise<void> {
    await this.profiles.removeContact(user.sub, id);
  }
}
