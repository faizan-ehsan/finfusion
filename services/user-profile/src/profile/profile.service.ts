import {
  Injectable,
  Inject,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { DB, type ProfileDb } from '../db/db.module.js';
import { profiles, profileMembers, contacts, users } from '../db/schema.js';

const TAG_RE = /^[a-z0-9_]{3,20}$/;

export type HandleKind = 'tag' | 'email' | 'phone';

/**
 * The placeholder a profile is seeded with before the user sets a real name.
 * Matched exactly, not by prefix, so someone who genuinely renames themselves
 * "FinFusion User Support" is still shown as typed.
 */
const PLACEHOLDER_NAME = 'FinFusion User';

/**
 * The name to show the sender before they confirm a payment.
 *
 * Prefers a real display name, but falls back to the @tag when the profile
 * still carries the seeded placeholder. Showing "FinFusion User" on a
 * confirmation screen is worse than showing nothing: title fetch exists to stop
 * a mistyped handle becoming an irreversible payment, and a name every account
 * shares confirms precisely nothing. The @tag at least matches what the sender
 * typed.
 */
export function payeeName(displayName: string | undefined, tag: string | null): string {
  if (displayName && displayName !== PLACEHOLDER_NAME) return displayName;
  if (tag) return `@${tag}`;
  return displayName ?? 'FinFusion user';
}

/**
 * Classifies a handle the way a person would type it, and normalises it to the
 * exact form stored in `identity.users`.
 *
 * Order matters: `@` is tested first because a leading `@` is unambiguous, and
 * an email is tested before a phone because "+1@x.com" is a legal address.
 * Returns null rather than throwing so the caller can answer "no match" without
 * leaking whether the input was even well-formed.
 */
export function parseHandle(raw: string): { kind: HandleKind; value: string } | null {
  const input = raw.trim();
  if (!input || input.length > 254) return null;

  if (input.startsWith('@')) {
    const tag = input.slice(1).toLowerCase();
    return TAG_RE.test(tag) ? { kind: 'tag', value: tag } : null;
  }

  if (input.includes('@')) {
    const email = input.toLowerCase();
    // Intentionally permissive: auth already validated the address at signup,
    // so a stricter regex here could only ever reject a real user's real email.
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? { kind: 'email', value: email } : null;
  }

  // Phone: strip the separators people type, keep a leading +.
  const digits = input.replace(/[\s().-]/g, '');
  if (/^\+?\d{7,15}$/.test(digits)) {
    return { kind: 'phone', value: digits.startsWith('+') ? digits : `+${digits}` };
  }

  // Falls through to a tag on purpose, including for all-digit input: @tags may
  // be numeric, so a digit string that failed phone validation is still worth
  // trying. Being wrong costs a 404; rejecting outright would mean nobody with
  // a numeric tag could ever be paid.
  const tag = input.toLowerCase();
  return TAG_RE.test(tag) ? { kind: 'tag', value: tag } : null;
}

@Injectable()
export class ProfileService {
  constructor(@Inject(DB) private readonly handle: ProfileDb) {}

  private get db() {
    return this.handle.db;
  }

  /** Ensure a default personal profile exists for a user (called lazily). */
  async ensureDefault(userId: string, displayName: string) {
    const [existing] = await this.db
      .select()
      .from(profiles)
      .where(and(eq(profiles.ownerUserId, userId), eq(profiles.isDefault, true)))
      .limit(1);
    if (existing) return existing;
    const [created] = await this.db
      .insert(profiles)
      .values({ ownerUserId: userId, displayName, isDefault: true })
      .returning();
    return created;
  }

  async list(userId: string) {
    return this.db.select().from(profiles).where(eq(profiles.ownerUserId, userId));
  }

  async createBusiness(userId: string, displayName: string, legalName?: string) {
    const [created] = await this.db
      .insert(profiles)
      .values({ ownerUserId: userId, type: 'business', displayName, legalName: legalName ?? null })
      .returning();
    await this.db
      .insert(profileMembers)
      .values({ profileId: created.id, userId, role: 'owner' });
    return created;
  }

  async update(
    userId: string,
    profileId: string,
    patch: Partial<{
      displayName: string;
      primaryCurrency: string;
      locale: string;
      country: string;
      avatarKey: string;
    }>,
  ) {
    await this.ownProfile(userId, profileId);
    const [updated] = await this.db
      .update(profiles)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(profiles.id, profileId))
      .returning();
    return updated;
  }

  // --- @tag ---------------------------------------------------------------
  async tagAvailable(tag: string): Promise<boolean> {
    if (!TAG_RE.test(tag)) return false;
    const [taken] = await this.db.select().from(users).where(eq(users.tag, tag)).limit(1);
    return !taken;
  }

  async setTag(userId: string, tag: string): Promise<{ tag: string }> {
    const normalized = tag.trim().toLowerCase();
    if (!TAG_RE.test(normalized)) {
      throw new ConflictException('Tag must be 3–20 chars: a–z, 0–9, underscore');
    }
    const [taken] = await this.db
      .select()
      .from(users)
      .where(and(eq(users.tag, normalized), ne(users.id, userId)))
      .limit(1);
    if (taken) throw new ConflictException('That @tag is already taken');
    await this.db.update(users).set({ tag: normalized }).where(eq(users.id, userId));
    return { tag: normalized };
  }

  // --- Recipient resolution (M03) -----------------------------------------

  /**
   * Turns a human-typed handle into a payable user.
   *
   * This is the "title fetch" for internal transfers (M03 §1): the sender sees
   * the recipient's real name *before* confirming, which is what stops a
   * mistyped @tag from becoming an irreversible payment to a stranger.
   *
   * Deliberately returns only `displayName` + `tag` — never the email or phone
   * that was used to find the user. Otherwise the endpoint would be a lookup
   * oracle: submit a phone number, get back the owner's email. Callers are
   * authenticated and the route is throttled for the same reason.
   */
  async resolveRecipient(handle: string): Promise<{
    userId: string;
    displayName: string;
    tag: string | null;
    avatarKey: string | null;
    matchedOn: HandleKind;
  }> {
    const parsed = parseHandle(handle);
    if (!parsed) throw new NotFoundException('No account matches that handle');

    const column =
      parsed.kind === 'tag' ? users.tag : parsed.kind === 'email' ? users.email : users.phone;

    const [row] = await this.db
      .select({ id: users.id, tag: users.tag, status: users.status })
      .from(users)
      .where(eq(column, parsed.value))
      .limit(1);

    // A locked or deleted account must look exactly like a non-existent one:
    // a distinguishable error would confirm the handle belongs to someone.
    if (!row || (row.status !== null && row.status !== 'active')) {
      throw new NotFoundException('No account matches that handle');
    }

    const [profile] = await this.db
      .select({ displayName: profiles.displayName, avatarKey: profiles.avatarKey })
      .from(profiles)
      .where(and(eq(profiles.ownerUserId, row.id), eq(profiles.isDefault, true)))
      .limit(1);

    return {
      userId: row.id,
      displayName: payeeName(profile?.displayName, row.tag),
      tag: row.tag,
      avatarKey: profile?.avatarKey ?? null,
      matchedOn: parsed.kind,
    };
  }

  /**
   * `resolveRecipient` for many handles at once.
   *
   * ## Why this exists
   *
   * M04's mass payouts validate up to **10,000** rows before an uploader
   * confirms, and screen 46 has to say "row 47: no such account" *at that
   * moment*. Doing that one handle at a time is 10,000 HTTP round-trips and
   * 10,000 queries to answer a question that is three `IN` lookups — one per
   * handle kind. That is the difference between a validation pass that takes a
   * few seconds and one that takes minutes, and P04 §Performance asks for the
   * former.
   *
   * ## What it deliberately does not do
   *
   * It returns nothing for a handle it cannot match, and it never says *why* —
   * exactly like the single version, and for the same reason: a locked account
   * and a non-existent one must be indistinguishable, or the endpoint confirms
   * that a handle belongs to someone.
   *
   * It is also internal-only. The single version is throttled because it is a
   * lookup oracle one handle at a time; a bulk version is a much better oracle,
   * so it is not reachable from the public API at all. The one user-facing path
   * that reaches it — payout validation — is bounded at 10k rows and throttled
   * at the batch level, and is recorded as a deliberate exposure in ADR-011.
   */
  async resolveMany(handles: string[]): Promise<
    Record<string, { userId: string; displayName: string; tag: string | null; matchedOn: HandleKind }>
  > {
    if (handles.length === 0) return {};

    // Group by kind so each becomes one query. The parsed value is what the
    // column holds; the raw string is what the caller asked about, and the reply
    // is keyed on the raw string so the caller need not re-normalise.
    const byKind = new Map<HandleKind, Map<string, string[]>>();
    for (const raw of handles) {
      const parsed = parseHandle(raw);
      if (!parsed) continue;
      let values = byKind.get(parsed.kind);
      // `new Map<string, string[]>()`, not a bare `new Map()`. Inside an
      // assignment-expression argument TypeScript infers `Map<any, any>` and
      // the element type is lost, so pushing a non-string in later would
      // typecheck.
      if (!values) byKind.set(parsed.kind, (values = new Map<string, string[]>()));
      const already = values.get(parsed.value);
      // One parsed value can come from several raw spellings (`@Ayesha` and
      // `@ayesha`), and all of them want the answer.
      if (already) already.push(raw);
      else values.set(parsed.value, [raw]);
    }

    const out: Record<
      string,
      { userId: string; displayName: string; tag: string | null; matchedOn: HandleKind }
    > = {};
    const found: Array<{ id: string; tag: string | null; kind: HandleKind; raws: string[] }> = [];

    for (const [kind, values] of byKind) {
      const column = kind === 'tag' ? users.tag : kind === 'email' ? users.email : users.phone;
      const rows = await this.db
        .select({ id: users.id, tag: users.tag, status: users.status, matched: column })
        .from(users)
        .where(inArray(column, [...values.keys()]));

      for (const row of rows) {
        // Same silence as the single version: a locked or deleted account is
        // simply absent from the reply.
        if (row.status !== null && row.status !== 'active') continue;
        const raws = values.get(row.matched as string) ?? [];
        found.push({ id: row.id, tag: row.tag, kind, raws });
      }
    }

    if (!found.length) return out;

    // One more query for the names, rather than one per hit.
    const names = await this.displayNames(found.map((f) => f.id));
    for (const f of found) {
      for (const raw of f.raws) {
        out[raw] = {
          userId: f.id,
          displayName: names[f.id] ?? payeeName(undefined, f.tag),
          tag: f.tag,
          matchedOn: f.kind,
        };
      }
    }
    return out;
  }

  /**
   * Display names for a set of user ids — the inverse of `resolveRecipient`.
   *
   * Batched because the caller (a payment notification) always needs at least
   * two, and N+1 lookups against another service is how a relay that drains 50
   * rows a tick turns into 100 HTTP round-trips.
   */
  async displayNames(userIds: string[]): Promise<Record<string, string>> {
    if (userIds.length === 0) return {};
    const rows = await this.db
      .select({
        ownerUserId: profiles.ownerUserId,
        displayName: profiles.displayName,
        isDefault: profiles.isDefault,
      })
      .from(profiles)
      .where(inArray(profiles.ownerUserId, userIds));

    // Tags, so a user who never set a name is still named as something the
    // other party would recognise.
    const tagRows = await this.db
      .select({ id: users.id, tag: users.tag })
      .from(users)
      .where(inArray(users.id, userIds));
    const tags = new Map(tagRows.map((t) => [t.id, t.tag]));

    const out: Record<string, string> = {};
    for (const r of rows) {
      // Prefer the default profile; fall back to any profile the user owns so a
      // business-only account still has a name.
      if (r.isDefault || !out[r.ownerUserId]) {
        out[r.ownerUserId] = payeeName(r.displayName, tags.get(r.ownerUserId) ?? null);
      }
    }

    // A user with a @tag but no profile row was previously left out entirely,
    // so every caller fell back to its own generic placeholder — "a FinFusion
    // user" on both sides of a payment, and on the receipt. The tag is a real
    // identifier the other party recognises, so it belongs here whether or not
    // a profile happens to exist.
    for (const id of userIds) {
      if (out[id]) continue;
      const tag = tags.get(id);
      if (tag) out[id] = `@${tag}`;
    }
    return out;
  }

  /**
   * `@tag`s for a set of user ids.
   *
   * Separate from `displayNames` rather than folded into it: a name is for
   * *showing* a person and a tag is for *addressing* one, and the callers differ.
   * The payments directory needs this because a recipient picker entry has to be
   * payable — `/payments/p2p` takes a handle, and a user id is not one. Ids with
   * no tag are simply absent, so the caller can tell "no tag" from "not asked".
   */
  async tags(userIds: string[]): Promise<Record<string, string>> {
    if (userIds.length === 0) return {};
    const rows = await this.db
      .select({ id: users.id, tag: users.tag })
      .from(users)
      .where(inArray(users.id, userIds));

    const out: Record<string, string> = {};
    for (const r of rows) if (r.tag) out[r.id] = r.tag;
    return out;
  }

  // --- Business team members ---------------------------------------------
  async addMember(userId: string, profileId: string, memberUserId: string, role: string) {
    await this.ownProfile(userId, profileId);
    try {
      await this.db.insert(profileMembers).values({
        profileId,
        userId: memberUserId,
        role: role as 'owner' | 'admin' | 'member' | 'viewer',
      });
    } catch {
      throw new ConflictException('User is already a member of this profile');
    }
    return this.listMembers(userId, profileId);
  }

  /**
   * The team, with each member's display name (web #105 TeamTable). The rows
   * alone carry user ids, which a screen cannot show a person; the names come
   * from the same lookup payment notifications use.
   */
  async listMembers(userId: string, profileId: string) {
    await this.ownProfile(userId, profileId);
    const rows = await this.db.select().from(profileMembers).where(eq(profileMembers.profileId, profileId));
    const names = await this.displayNames(rows.map((r) => r.userId));
    return rows.map((r) => ({ ...r, displayName: names[r.userId] ?? null }));
  }

  // --- Contacts -----------------------------------------------------------
  listContacts(userId: string) {
    return this.db.select().from(contacts).where(eq(contacts.ownerUserId, userId));
  }

  async addContact(
    userId: string,
    input: { name: string; tag?: string; email?: string; phone?: string; favorite?: boolean },
  ) {
    const [created] = await this.db
      .insert(contacts)
      .values({
        ownerUserId: userId,
        name: input.name,
        tag: input.tag ?? null,
        email: input.email ?? null,
        phone: input.phone ?? null,
        favorite: input.favorite ?? false,
      })
      .returning();
    return created;
  }

  /**
   * Edits a saved contact — most often to star or unstar it.
   *
   * Without this, `favorite` was settable only at the moment a contact was
   * first saved, which made "favourites" a decision you had to get right before
   * you had ever paid the person. The payments service's recipient picker reads
   * this flag, so a favourite nobody can set is a feature that renders empty.
   */
  async updateContact(
    userId: string,
    contactId: string,
    patch: Partial<{ name: string; tag: string; email: string; phone: string; favorite: boolean }>,
  ) {
    const [existing] = await this.db
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, contactId), eq(contacts.ownerUserId, userId)))
      .limit(1);
    // 404 rather than 403 — someone else's contact id should not be
    // distinguishable from one that does not exist.
    if (!existing) throw new NotFoundException('Contact not found');

    const [updated] = await this.db
      .update(contacts)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.tag !== undefined ? { tag: patch.tag } : {}),
        ...(patch.email !== undefined ? { email: patch.email } : {}),
        ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
        ...(patch.favorite !== undefined ? { favorite: patch.favorite } : {}),
      })
      .where(eq(contacts.id, contactId))
      .returning();
    return updated;
  }

  async removeContact(userId: string, contactId: string): Promise<void> {
    const [c] = await this.db
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, contactId), eq(contacts.ownerUserId, userId)))
      .limit(1);
    if (!c) throw new NotFoundException('Contact not found');
    await this.db.delete(contacts).where(eq(contacts.id, contactId));
  }

  private async ownProfile(userId: string, profileId: string) {
    const [p] = await this.db
      .select()
      .from(profiles)
      .where(and(eq(profiles.id, profileId), eq(profiles.ownerUserId, userId)))
      .limit(1);
    if (!p) throw new ForbiddenException('Profile not found for this user');
    return p;
  }
}
