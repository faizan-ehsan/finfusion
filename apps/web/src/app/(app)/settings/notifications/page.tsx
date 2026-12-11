'use client';

import { useCallback, useEffect, useState } from 'react';
import { BellOff, Mail } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

type Channels = { email: boolean; sms: boolean; push: boolean; inApp: boolean };
interface Pref extends Channels {
  category: string;
}
interface Settings {
  quietHours: { enabled: boolean; start: string; end: string };
  timeZone: string;
  digest: { enabled: boolean; hour: number; lastSentAt: string | null };
}

/**
 * The categories the notification templates actually declare. The page used to
 * offer three — security, account, general — and not `money` or `business`,
 * which between them carry 81 of the 99 templates: the notifications a person
 * gets most were the ones they could not turn off (Phase 0–7 audit).
 */
const CATEGORIES = ['security', 'money', 'account', 'business', 'general'] as const;
const CHANNELS: Array<keyof Channels> = ['inApp', 'email', 'sms', 'push'];

/**
 * Web #108 — per-category channel toggles, quiet hours and the daily digest.
 * Security alerts cannot be silenced by quiet hours (the service delivers them
 * regardless), and the page says so rather than offering a switch that would
 * not be honoured.
 */
export default function NotificationPrefsPage() {
  const t = useT();
  const f = useFmt();
  const { ready } = useRequireAuth();
  const [prefs, setPrefs] = useState<Record<string, Channels>>({});
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const [p, s] = await Promise.all([
      api.get<{ data: Pref[] }>('/notifications/preferences'),
      api.get<Settings>('/notifications/settings'),
    ]);
    const map: Record<string, Channels> = {};
    for (const c of CATEGORIES) map[c] = { email: true, sms: true, push: true, inApp: true };
    for (const row of p.data) map[row.category] = { email: row.email, sms: row.sms, push: row.push, inApp: row.inApp };
    setPrefs(map);
    setSettings(s);
    setLoading(false);
  }, []);

  useEffect(() => {
    if (ready) void load().catch(() => setLoading(false));
  }, [ready, load]);

  async function toggle(category: string, key: keyof Channels) {
    const before = prefs[category];
    const next = { ...before, [key]: !before[key] };
    setPrefs((prev) => ({ ...prev, [category]: next }));
    try {
      await api.put('/notifications/preferences', { category, ...next });
      setNote({ ok: true, text: t('s.notif.saved') });
    } catch {
      setPrefs((prev) => ({ ...prev, [category]: before }));
      setNote({ ok: false, text: t('s.notif.failed') });
    }
  }

  async function saveSettings() {
    if (!settings) return;
    setSaving(true);
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || settings.timeZone;
      const s = await api.put<Settings>('/notifications/settings', {
        quietEnabled: settings.quietHours.enabled,
        quietStart: settings.quietHours.start,
        quietEnd: settings.quietHours.end,
        timeZone: zone,
        digestEnabled: settings.digest.enabled,
        digestHour: settings.digest.hour,
      });
      setSettings(s);
      setNote({ ok: true, text: t('s.notif.saved') });
    } catch {
      setNote({ ok: false, text: t('s.notif.failed') });
    } finally {
      setSaving(false);
    }
  }

  if (!ready) return <PageLoading />;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('s.notif.title')} />
      <p aria-live="polite" className={cn('mb-3 min-h-5 text-sm', note?.ok ? 'text-success' : 'text-danger')}>
        {note?.text}
      </p>
      {loading ? (
        <div className="space-y-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-28 rounded-lg" />
          ))}
        </div>
      ) : (
        <div className="space-y-4">
          {CATEGORIES.map((c) => (
            <section key={c} className="rounded-lg border border-border bg-surface p-5" aria-labelledby={`cat-${c}`}>
              <h2 id={`cat-${c}`} className="font-medium text-text">
                {t(`s.notif.cat.${c}` as MessageKey)}
              </h2>
              <p className="mb-4 text-sm text-muted">{t(`s.notif.catDesc.${c}` as MessageKey)}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby={`cat-${c}`}>
                {CHANNELS.map((ch) => {
                  const on = prefs[c]?.[ch];
                  return (
                    <button
                      key={ch}
                      onClick={() => void toggle(c, ch)}
                      aria-pressed={on}
                      className={cn(
                        'rounded-full border px-4 py-1.5 text-sm font-medium transition-all',
                        on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted hover:bg-surface-2',
                      )}
                    >
                      {t(`s.notif.ch.${ch}` as MessageKey)}
                    </button>
                  );
                })}
              </div>
            </section>
          ))}

          {settings && (
            <>
              <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="quiet-h">
                <div className="mb-3 flex items-start gap-3">
                  <BellOff className="mt-0.5 h-5 w-5 text-primary" aria-hidden />
                  <div>
                    <h2 id="quiet-h" className="font-medium text-text">{t('s.notif.quiet')}</h2>
                    <p className="text-sm text-muted">{t('s.notif.quietDesc')}</p>
                  </div>
                </div>
                <Toggle
                  label={t('s.notif.quietOn')}
                  checked={settings.quietHours.enabled}
                  onChange={(v) => setSettings({ ...settings, quietHours: { ...settings.quietHours, enabled: v } })}
                />
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <TimeField
                    label={t('s.notif.from')}
                    value={settings.quietHours.start}
                    disabled={!settings.quietHours.enabled}
                    onChange={(v) => setSettings({ ...settings, quietHours: { ...settings.quietHours, start: v } })}
                  />
                  <TimeField
                    label={t('s.notif.to')}
                    value={settings.quietHours.end}
                    disabled={!settings.quietHours.enabled}
                    onChange={(v) => setSettings({ ...settings, quietHours: { ...settings.quietHours, end: v } })}
                  />
                </div>
                <p className="mt-2 text-xs text-muted">
                  {t('s.notif.timeZone', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone || settings.timeZone })}
                </p>
              </section>

              <section className="rounded-lg border border-border bg-surface p-5" aria-labelledby="digest-h">
                <div className="mb-3 flex items-start gap-3">
                  <Mail className="mt-0.5 h-5 w-5 text-primary" aria-hidden />
                  <div>
                    <h2 id="digest-h" className="font-medium text-text">{t('s.notif.digest')}</h2>
                    <p className="text-sm text-muted">{t('s.notif.digestDesc')}</p>
                  </div>
                </div>
                <Toggle
                  label={t('s.notif.digestOn')}
                  checked={settings.digest.enabled}
                  onChange={(v) => setSettings({ ...settings, digest: { ...settings.digest, enabled: v } })}
                />
                <label className="mt-3 block max-w-48 text-sm">
                  <span className="mb-1 block font-medium text-text">{t('s.notif.digestHour')}</span>
                  <select
                    value={settings.digest.hour}
                    disabled={!settings.digest.enabled}
                    onChange={(e) => setSettings({ ...settings, digest: { ...settings.digest, hour: Number(e.target.value) } })}
                    className="h-10 w-full rounded-md border border-border bg-bg px-3 text-sm text-text disabled:opacity-60"
                    dir="ltr"
                  >
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={h}>
                        {String(h).padStart(2, '0')}:00
                      </option>
                    ))}
                  </select>
                </label>
                {settings.digest.lastSentAt && (
                  <p className="mt-2 text-xs text-muted">{t('s.notif.lastDigest', { when: f.dateTime(settings.digest.lastSentAt) })}</p>
                )}
              </section>

              <Button loading={saving} onClick={() => void saveSettings()}>
                {t('s.notif.save')}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3">
      <span className="text-sm text-text">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={cn('relative h-6 w-11 rounded-full transition-colors', checked ? 'bg-primary' : 'bg-border')}
      >
        <span
          className={cn(
            'absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all',
            checked ? 'start-[1.375rem]' : 'start-0.5',
          )}
        />
      </button>
    </label>
  );
}

function TimeField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium text-text">{label}</span>
      <input
        type="time"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        dir="ltr"
        className="h-10 w-full rounded-md border border-border bg-bg px-3 text-sm text-text disabled:opacity-60"
      />
    </label>
  );
}
