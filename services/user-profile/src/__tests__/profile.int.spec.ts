import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createDatabase, runMigrations } from '@finfusion/persistence';
import { schema } from '../db/schema.js';
import type { ProfileDb } from '../db/db.module.js';
import { ProfileService, payeeName } from '../profile/profile.service.js';
import { ProfileController } from '../profile/profile.controller.js';

/**
 * Profiles, @tags, business teams, contacts, and recipient resolution (M01,
 * M03 "title fetch"). Until the Phase 0–7 audit the service had one parser
 * test; the lookup-oracle rules below were documented and never checked.
 */
const here = dirname(fileURLToPath(import.meta.url));
const TEST_DATABASE = 'finfusion_profile_test';
let handle: ProfileDb;
let svc: ProfileService;
let ctl: ProfileController;
const KEY = process.env.INTERNAL_API_KEY ?? 'dev-internal-key';
const user = (sub: string) => ({ sub }) as never;

async function testUrl(): Promise<string> {
  const base = new URL(process.env.DATABASE_URL ?? 'postgres://finfusion:finfusion@localhost:5433/finfusion');
  const admin = new URL(base.toString());
  admin.pathname = '/postgres';
  const a = createDatabase({}, { url: admin.toString(), max: 1 });
  try {
    const found = await a.client`SELECT 1 FROM pg_database WHERE datname = ${TEST_DATABASE}`;
    if (found.length === 0) await a.client.unsafe(`CREATE DATABASE "${TEST_DATABASE}"`).catch(() => undefined);
  } finally {
    await a.client.end({ timeout: 5 });
  }
  base.pathname = `/${TEST_DATABASE}`;
  return base.toString();
}

async function account(opts: { tag?: string; status?: string; phone?: string } = {}) {
  const id = randomUUID();
  const email = `${id}@profile.test`;
  await handle.client`INSERT INTO identity.users (id, email, phone, tag, status, tier)
    VALUES (${id}, ${email}, ${opts.phone ?? null}, ${opts.tag ?? null}, ${opts.status ?? 'active'}, 'tier1')`;
  return { id, email };
}
const tag = () => `t${randomUUID().replace(/-/g, '').slice(0, 12)}`;

beforeAll(async () => {
  handle = createDatabase(schema, { url: await testUrl(), schema: 'identity' });
  await runMigrations(handle.client, 'identity', join(here, '..', '..', '..', 'auth', 'src', 'db', 'migrations'));
  await runMigrations(handle.client, 'identity', join(here, '..', 'db', 'migrations'));
  svc = new ProfileService(handle);
  ctl = new ProfileController(svc);
});
afterAll(async () => {
  await handle.close();
});

describe('profiles and @tags', () => {
  it('creates a default profile once, lists it with the tag, and lets only the owner edit it', async () => {
    const t = tag();
    const a = await account({ tag: t });
    const me = await ctl.me(user(a.id));
    expect(me.data).toHaveLength(1);
    expect(me.tag).toBe(t);
    expect((await ctl.me(user(a.id))).data).toHaveLength(1); // ensureDefault is idempotent
    const p = me.data[0];
    expect((await ctl.update(user(a.id), p.id, { displayName: 'Ayesha Khan' })).displayName).toBe('Ayesha Khan');
    const b = await account();
    await expect(svc.update(b.id, p.id, { displayName: 'Hijack' })).rejects.toThrow(/not found for this user/);
  });

  it('claims a tag, refuses a taken or malformed one, and says which are free', async () => {
    const a = await account();
    const b = await account();
    const t = tag();
    expect((await ctl.tagAvailability(t)).available).toBe(true);
    expect(await ctl.setTag(user(a.id), { tag: ` ${t.toUpperCase()} ` })).toEqual({ tag: t });
    expect((await ctl.tagAvailability(t)).available).toBe(false);
    await expect(svc.setTag(b.id, t)).rejects.toThrow(/already taken/);
    await expect(svc.setTag(b.id, 'no!')).rejects.toThrow(/3–20 chars/);
    expect(await svc.tagAvailable('x')).toBe(false);
    expect(await svc.setTag(a.id, t)).toEqual({ tag: t }); // your own tag again is fine
  });
});

describe('business profiles and teams (web #105, mobile #91)', () => {
  it('creates a business with its owner as a member, adds a teammate once, and keeps it to the owner', async () => {
    const owner = await account();
    const mate = await account();
    const biz = await ctl.business(user(owner.id), { displayName: 'Chai & Co', legalName: 'Chai & Co (Pvt) Ltd' });
    expect(biz.type).toBe('business');
    expect((await ctl.members(user(owner.id), biz.id)).data.map((m) => m.role)).toEqual(['owner']);
    const after = await ctl.addMember(user(owner.id), biz.id, { memberUserId: mate.id, role: 'admin' } as never);
    expect(after.data.map((m) => m.role).sort()).toEqual(['admin', 'owner']);
    expect(after.data.every((m) => 'displayName' in m)).toBe(true); // a name to show, not just an id
    await expect(svc.addMember(owner.id, biz.id, mate.id, 'member')).rejects.toThrow(/already a member/);
    await expect(svc.listMembers(mate.id, biz.id)).rejects.toThrow(/not found for this user/);
    expect((await svc.list(owner.id)).some((p) => p.id === biz.id)).toBe(true);
  });
});

describe('recipient resolution — a title fetch, never a lookup oracle', () => {
  it('finds by @tag, email or phone, answers name and tag only, and treats a locked account as absent', async () => {
    const t = tag();
    // A fresh number each run — the suite keeps its database between runs and
    // `users_phone_uq` would refuse a fixed one the second time.
    const digits = String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
    const a = await account({ tag: t, phone: `+92300${digits}` });
    await svc.ensureDefault(a.id, 'FinFusion User');
    const byTag = await ctl.resolve(`@${t.toUpperCase()}`);
    expect(byTag).toMatchObject({ userId: a.id, displayName: `@${t}`, tag: t, matchedOn: 'tag' }); // placeholder name → tag
    expect(Object.keys(byTag)).not.toContain('email');
    expect((await ctl.resolveInternal(a.email.toUpperCase(), KEY)).matchedOn).toBe('email');
    expect((await svc.resolveRecipient(`+92 300 ${digits.slice(0, 3)} ${digits.slice(3)}`)).matchedOn).toBe('phone');

    const locked = await account({ tag: tag(), status: 'locked' });
    await expect(svc.resolveRecipient(locked.email)).rejects.toThrow(/No account matches/);
    await expect(svc.resolveRecipient('@no')).rejects.toThrow(/No account matches/);
    await expect(svc.resolveRecipient('')).rejects.toThrow(/No account matches/);
    expect(() => ctl.resolve(undefined)).toThrow(/required/);
    expect(() => ctl.resolveInternal('x', 'wrong')).toThrow(/internal key/);
    expect(() => ctl.resolveInternal(undefined, KEY)).toThrow(/required/);
  });

  it('resolves many at once, keyed by what was asked, silent about misses', async () => {
    const t = tag();
    const a = await account({ tag: t });
    await svc.update(a.id, (await svc.ensureDefault(a.id, 'Usman Raza')).id, { displayName: 'Usman Raza' });
    const locked = await account({ tag: tag(), status: 'locked' });
    const out = await ctl.resolveMany({ handles: [`@${t}`, `@${t.toUpperCase()}`, a.email, locked.email, 'nobody@x.test', '!!', 42] }, KEY);
    expect(out.data[`@${t}`]).toMatchObject({ userId: a.id, displayName: 'Usman Raza' });
    expect(out.data[`@${t.toUpperCase()}`].userId).toBe(a.id);
    expect(out.data[a.email].matchedOn).toBe('email');
    expect(out.data[locked.email]).toBeUndefined();
    expect(await svc.resolveMany([])).toEqual({});
    expect(await svc.resolveMany(['nobody@x.test'])).toEqual({});
    await expect(ctl.resolveMany({ handles: [] }, KEY)).rejects.toThrow(/non-empty/);
    await expect(ctl.resolveMany({ handles: Array(10_001).fill('x') }, KEY)).rejects.toThrow(/at most 10000/);
  });

  it('names and tags by id, falling back to the tag when there is no profile', async () => {
    const t = tag();
    const noProfile = await account({ tag: t });
    const named = await account();
    await svc.update(named.id, (await svc.ensureDefault(named.id, 'x')).id, { displayName: 'Sana Malik' });
    await svc.createBusiness(named.id, 'Sana Store');
    const names = await ctl.displayNames(`${noProfile.id}, ${named.id}`, KEY);
    expect(names.data).toEqual({ [noProfile.id]: `@${t}`, [named.id]: 'Sana Malik' });
    expect((await ctl.tags(noProfile.id, KEY)).data).toEqual({ [noProfile.id]: t });
    expect(await svc.displayNames([])).toEqual({});
    expect(await svc.tags([])).toEqual({});
    await expect(ctl.displayNames('', KEY)).rejects.toThrow(/required/);
    await expect(ctl.tags(Array(101).fill(noProfile.id).join(','), KEY)).rejects.toThrow(/at most 100/);
    await expect(ctl.displayNames(Array(101).fill(noProfile.id).join(','), KEY)).rejects.toThrow(/at most 100/);
    await expect(ctl.tags(undefined, KEY)).rejects.toThrow(/required/);
    expect(payeeName(undefined, null)).toBe('FinFusion user');
  });
});

describe('contacts', () => {
  it('adds, stars, edits and removes — and someone else’s contact is “not found”', async () => {
    const a = await account();
    const b = await account();
    const c = await ctl.addContact(user(a.id), { name: 'Ali', tag: 'ali_k' });
    expect(c.favorite).toBe(false);
    const starred = await ctl.updateContact(user(a.id), c.id, { favorite: true, name: 'Ali Khan', email: 'ali@x.test', phone: '+923000000001', tag: 'ali_khan' });
    expect(starred).toMatchObject({ favorite: true, name: 'Ali Khan', tag: 'ali_khan' });
    await expect(svc.updateContact(b.id, c.id, { favorite: false })).rejects.toThrow(/Contact not found/);
    expect((await ctl.contacts(user(a.id))).data).toHaveLength(1);
    expect((await ctl.contactsInternal(a.id, 'true', KEY)).data).toHaveLength(1);
    expect((await ctl.contactsInternal(a.id, undefined, KEY)).data).toHaveLength(1);
    await expect(ctl.contactsInternal(undefined, undefined, KEY)).rejects.toThrow(/required/);
    await expect(svc.removeContact(b.id, c.id)).rejects.toThrow(/Contact not found/);
    await ctl.removeContact(user(a.id), c.id);
    expect(await svc.listContacts(a.id)).toHaveLength(0);
  });
});
