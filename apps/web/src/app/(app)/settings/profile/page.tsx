'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AtSign, Check, X, Loader2, ChevronRight } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { api } from '@/lib/api';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useDirection, type Locale } from '@/lib/direction';
import { useT } from '@/lib/i18n';

interface Profile {
  id: string;
  type: 'personal' | 'business';
  displayName: string;
  primaryCurrency: string;
  locale: string;
}

/** The currencies a wallet can hold in the sandbox (M02), offered as the display currency. */
const CURRENCIES = ['PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR'];

/**
 * Web #104 — profile: avatar (initials), name, @tag, primary currency,
 * language and theme. Language and currency were shown as greyed-out fields
 * nobody could change, though the service has always accepted both; and the
 * @tag box started empty even for someone who already had one (Phase 0–7
 * audit). Choosing a language here also switches the app to it.
 */
export default function ProfilePage() {
  const t = useT();
  const { setLocale } = useDirection();
  const { ready } = useRequireAuth();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [tag, setTag] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [currency, setCurrency] = useState('PKR');
  const [language, setLanguage] = useState<Locale>('en');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const r = await api.get<{ data: Profile[]; tag: string | null }>('/profile');
    const p = r.data.find((x) => x.type === 'personal') ?? r.data[0];
    setTag(r.tag);
    if (p) {
      setProfile(p);
      setDisplayName(p.displayName);
      setCurrency(p.primaryCurrency);
      setLanguage(p.locale === 'ur' ? 'ur' : 'en');
    }
  }, []);
  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  async function save() {
    if (!profile) return;
    setSaving(true);
    setMsg(null);
    try {
      await api.patch(`/profile/${profile.id}`, { displayName: displayName.trim(), primaryCurrency: currency, locale: language });
      setLocale(language);
      setMsg({ ok: true, text: t('s.prof.saved') });
    } catch {
      setMsg({ ok: false, text: t('s.prof.failed') });
    } finally {
      setSaving(false);
    }
  }

  if (!ready || !profile) return <PageLoading />;

  const initial = (displayName.trim()[0] ?? 'F').toUpperCase();

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('s.prof.title')} />
      <div className="space-y-6">
        <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="details-h">
          <div className="mb-5 flex items-center gap-4">
            <span aria-hidden className="grid h-16 w-16 place-items-center rounded-2xl bg-gradient-brand text-2xl font-extrabold text-white">
              {initial}
            </span>
            <div className="min-w-0">
              <h2 id="details-h" className="truncate text-lg font-semibold text-text">
                {displayName || t('s.prof.details')}
              </h2>
              {tag && (
                <p className="text-sm text-muted" dir="ltr">
                  @{tag}
                </p>
              )}
            </div>
          </div>
          <div className="space-y-4">
            <Field label={t('s.prof.displayName')} value={displayName} maxLength={80} onChange={(e) => setDisplayName(e.target.value)} />
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block text-sm">
                <span className="mb-1.5 block font-medium text-text">{t('s.prof.currency')}</span>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="h-11 w-full rounded-lg border border-border bg-surface px-3 text-sm text-text"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="mb-1.5 block font-medium text-text">{t('s.prof.language')}</span>
                <select
                  value={language}
                  onChange={(e) => setLanguage(e.target.value === 'ur' ? 'ur' : 'en')}
                  className="h-11 w-full rounded-lg border border-border bg-surface px-3 text-sm text-text"
                >
                  <option value="en">{t('s.prof.lang.en')}</option>
                  <option value="ur">{t('s.prof.lang.ur')}</option>
                </select>
              </label>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-text">{t('s.prof.theme')}</span>
              <ThemeToggle />
            </div>
            <div className="flex items-center gap-3">
              <Button loading={saving} onClick={() => void save()} disabled={!displayName.trim()}>
                {t('s.prof.save')}
              </Button>
              {msg && (
                <span role={msg.ok ? 'status' : 'alert'} className={msg.ok ? 'flex items-center gap-1 text-sm text-success' : 'text-sm text-danger'}>
                  {msg.ok && <Check className="h-4 w-4" aria-hidden />} {msg.text}
                </span>
              )}
            </div>
          </div>
        </section>

        <TagClaim current={tag} onClaimed={setTag} />

        <nav aria-label={t('s.prof.links')} className="divide-y divide-border rounded-lg border border-border bg-surface">
          {(
            [
              ['/settings/security', 'a.sec.title'],
              ['/settings/devices', 'a.dev.title'],
              ['/settings/notifications', 's.notif.title'],
              ['/settings/verification', 's.ver.title'],
              ['/settings/business', 's.biz.title'],
            ] as const
          ).map(([href, key]) => (
            <Link key={href} href={href} className="flex items-center justify-between px-5 py-3.5 text-sm text-text hover:bg-surface-2">
              {t(key)}
              <ChevronRight className="h-4 w-4 text-muted rtl:rotate-180" aria-hidden />
            </Link>
          ))}
        </nav>
      </div>
    </div>
  );
}

function TagClaim({ current, onClaimed }: { current: string | null; onClaimed: (tag: string) => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [tag, setTag] = useState('');
  const [status, setStatus] = useState<'idle' | 'checking' | 'available' | 'taken' | 'invalid'>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const value = tag.trim().toLowerCase();
    if (!value) {
      setStatus('idle');
      return;
    }
    if (!/^[a-z0-9_]{3,20}$/.test(value)) {
      setStatus('invalid');
      return;
    }
    if (value === current) {
      setStatus('idle');
      return;
    }
    setStatus('checking');
    // The async work is wrapped and explicitly discarded: `setTimeout` takes a
    // `void` callback, and the `catch` below is the real handler.
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const r = await api.get<{ available: boolean }>(`/profile/tag/${encodeURIComponent(value)}/availability`, false);
          setStatus(r.available ? 'available' : 'taken');
        } catch {
          setStatus('idle');
        }
      })();
    }, 400);
    return () => clearTimeout(timer);
  }, [tag, current]);

  async function claim() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.put<{ tag: string }>('/profile/tag', { tag: tag.trim().toLowerCase() });
      onClaimed(r.tag);
      setEditing(false);
      setTag('');
    } catch {
      setError(t('s.prof.tagFailed'));
    } finally {
      setBusy(false);
    }
  }

  const value = tag.trim().toLowerCase();

  return (
    <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="tag-h">
      <h2 id="tag-h" className="mb-1 font-medium text-text">
        {t('s.prof.tag')}
      </h2>
      <p className="mb-4 text-sm text-muted">{t('s.prof.tagDesc')}</p>
      {current && !editing ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-success/30 bg-success/10 px-3 py-2.5">
          <span className="flex items-center gap-2 text-sm font-medium text-success">
            <Check className="h-4 w-4" aria-hidden /> {t('s.prof.tagCurrent', { tag: current })}
          </span>
          <button type="button" className="text-sm text-primary hover:underline" onClick={() => setEditing(true)}>
            {t('s.prof.tagChange')}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <Field
            leftIcon={<AtSign className="h-4 w-4" />}
            placeholder="yourname"
            value={tag}
            dir="ltr"
            aria-label={t('s.prof.tag')}
            onChange={(e) => setTag(e.target.value.replace(/\s/g, ''))}
            error={status === 'taken' ? t('s.prof.tagTaken') : status === 'invalid' ? t('s.prof.tagInvalid') : null}
            rightSlot={<TagStatus status={status} />}
          />
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <Button loading={busy} disabled={status !== 'available'} onClick={() => void claim()}>
            {t('s.prof.tagClaim', { tag: value || 'tag' })}
          </Button>
        </div>
      )}
    </section>
  );
}

function TagStatus({ status }: { status: string }) {
  if (status === 'checking') return <Loader2 className="h-4 w-4 animate-spin text-muted" aria-hidden />;
  if (status === 'available') return <Check className="h-4 w-4 text-success" aria-hidden />;
  if (status === 'taken' || status === 'invalid') return <X className="h-4 w-4 text-danger" aria-hidden />;
  return null;
}
