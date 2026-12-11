'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Building2, User, Users, ShieldCheck, ExternalLink, Plus } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useAuth } from '@/stores/auth';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';

interface Profile {
  id: string;
  type: 'personal' | 'business';
  displayName: string;
  legalName: string | null;
}
interface Member {
  userId: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  displayName: string | null;
}
type Role = 'admin' | 'member' | 'viewer';
const ROLES: Role[] = ['admin', 'member', 'viewer'];

/**
 * Web #105 — business profile: a business under the same sign-in (M01 §2
 * "multi-profile under one login"), its team and their roles (TeamTable,
 * RoleSelect), and where business verification happens. KYB itself — the
 * documents and review — belongs to the merchant portal (M06), which this links
 * to rather than repeating.
 *
 * Reached from the sign-up flow with `?new=1` when "Business" was chosen.
 */
function BusinessInner() {
  const t = useT();
  const params = useSearchParams();
  const { ready } = useRequireAuth();
  const me = useAuth((s) => s.userId);
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(params.get('new') === '1');

  const load = useCallback(async () => {
    const r = await api.get<{ data: Profile[] }>('/profile');
    setProfiles(r.data);
    setSelected((cur) => cur ?? r.data.find((p) => p.type === 'business')?.id ?? null);
  }, []);
  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  if (!ready || !profiles) return <PageLoading />;
  const businesses = profiles.filter((p) => p.type === 'business');
  const current = businesses.find((b) => b.id === selected) ?? null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('s.biz.title')} back="/settings/profile" />
      <p className="-mt-4 mb-6 text-sm text-muted">{t('s.biz.subtitle')}</p>
      <div className="space-y-6">
        <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="profiles-h">
          <h2 id="profiles-h" className="mb-3 font-medium text-text">
            {t('s.biz.profiles')}
          </h2>
          <ul className="space-y-2">
            {profiles.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  disabled={p.type !== 'business'}
                  onClick={() => setSelected(p.id)}
                  aria-pressed={p.id === selected}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-start transition-colors',
                    p.id === selected ? 'border-primary bg-primary/6' : 'border-border',
                    p.type === 'business' && 'hover:bg-surface-2',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {p.type === 'business' ? (
                      <Building2 className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                    ) : (
                      <User className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                    )}
                    <span className="truncate text-sm font-medium text-text" dir="auto">
                      {p.displayName}
                    </span>
                  </span>
                  <span className="text-xs text-muted">{p.type === 'business' ? t('s.biz.business') : t('s.biz.personal')}</span>
                </button>
              </li>
            ))}
          </ul>
          {businesses.length === 0 && !creating && <p className="mt-3 text-sm text-muted">{t('s.biz.none')}</p>}
          {creating ? (
            <CreateBusiness
              onCreated={async (id) => {
                setCreating(false);
                setSelected(id);
                await load();
              }}
            />
          ) : (
            <Button variant="outline" size="sm" className="mt-4" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" aria-hidden /> {t('s.biz.create')}
            </Button>
          )}
        </section>

        {current && <Team profile={current} me={me} />}

        <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="kyb-h">
          <h2 id="kyb-h" className="mb-1 flex items-center gap-2 font-medium text-text">
            <ShieldCheck className="h-4 w-4 text-primary" aria-hidden /> {t('s.biz.kyb')}
          </h2>
          <p className="mb-4 text-sm text-muted">{t('s.biz.kybDesc')}</p>
          <Link href="/m/onboard" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
            {t('s.biz.kybOpen')} <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </section>
      </div>
    </div>
  );
}

function CreateBusiness({ onCreated }: { onCreated: (id: string) => void | Promise<void> }) {
  const t = useT();
  const [name, setName] = useState('');
  const [legal, setLegal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const p = await api.post<Profile>('/profile/business', {
        displayName: name.trim(),
        ...(legal.trim() ? { legalName: legal.trim() } : {}),
      });
      await onCreated(p.id);
    } catch {
      setError(t('s.biz.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-4 space-y-3 rounded-md border border-dashed border-border p-4">
      <Field label={t('s.biz.name')} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} required />
      <Field label={t('s.biz.legalName')} hint={t('s.biz.legalHint')} value={legal} maxLength={160} onChange={(e) => setLegal(e.target.value)} />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <Button type="submit" loading={busy} disabled={!name.trim()}>
        {t('s.biz.create')}
      </Button>
    </form>
  );
}

function Team({ profile, me }: { profile: Profile; me: string | null }) {
  const t = useT();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [handle, setHandle] = useState('');
  const [role, setRole] = useState<Role>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api.get<{ data: Member[] }>(`/profile/${profile.id}/members`);
    setMembers(r.data);
  }, [profile.id]);
  useEffect(() => {
    void load().catch(() => setMembers([]));
  }, [load]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const who = await api.get<{ userId: string }>(`/profile/resolve?handle=${encodeURIComponent(handle.trim())}`);
      const r = await api.post<{ data: Member[] }>(`/profile/${profile.id}/members`, { memberUserId: who.userId, role });
      setMembers(r.data);
      setHandle('');
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 409
          ? t('s.biz.inviteAlready')
          : err instanceof ApiError && err.status === 404
            ? t('s.biz.inviteNotFound')
            : t('s.biz.failed'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="team-h">
      <h2 id="team-h" className="flex items-center gap-2 font-medium text-text">
        <Users className="h-4 w-4 text-primary" aria-hidden /> {t('s.biz.team')}
      </h2>
      <p className="mb-4 text-sm text-muted">{t('s.biz.teamDesc', { name: profile.displayName })}</p>
      {members === null ? (
        <div className="skeleton h-16 rounded-md" />
      ) : (
        <table className="w-full text-sm">
          <tbody className="divide-y divide-border">
            {members.map((m) => (
              <tr key={m.userId}>
                <td className="py-2.5 text-text" dir="auto">
                  {m.displayName ?? '—'} {m.userId === me && <span className="text-xs text-muted">({t('s.biz.you')})</span>}
                </td>
                <td className="py-2.5 text-end text-muted">{t(`s.biz.role.${m.role}` as MessageKey)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form onSubmit={add} className="mt-5 space-y-3 border-t border-border pt-4">
        <p className="text-sm font-medium text-text">{t('s.biz.invite')}</p>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <Field aria-label={t('s.biz.inviteHandle')} placeholder={t('s.biz.inviteHandle')} value={handle} onChange={(e) => setHandle(e.target.value)} dir="ltr" required />
          <label className="block">
            <span className="sr-only">{t('s.biz.inviteRole')}</span>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className="h-11 w-full rounded-lg border border-border bg-surface px-3 text-sm text-text"
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`s.biz.role.${r}` as MessageKey)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-xs text-muted">{t(`s.biz.roleHint.${role}` as MessageKey)}</p>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <Button type="submit" size="sm" loading={busy} disabled={!handle.trim()}>
          {t('s.biz.inviteAdd')}
        </Button>
      </form>
    </section>
  );
}

export default function BusinessProfilePage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <BusinessInner />
    </Suspense>
  );
}
