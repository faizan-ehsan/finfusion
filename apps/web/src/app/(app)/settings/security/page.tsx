'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Lock, ShieldCheck, KeyRound, LifeBuoy, Fingerprint, MailCheck, History, MonitorSmartphone, ChevronRight, Trash2, CheckCircle2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Field } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { StepUpDialog } from '@/components/step-up-dialog';
import { TotpEnrollment } from '@/components/auth/totp-enrollment';
import { RecoveryCodesCard } from '@/components/auth/recovery-codes-card';
import { api, ApiError } from '@/lib/api';
import { passkeyRegister, passkeysSupported } from '@/lib/webauthn';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

/**
 * Web #106 — Security: password, two-step sign-in, recovery codes, passkeys,
 * the anti-phishing code, how sensitive actions are confirmed, and the
 * account's recent security activity. Taking a factor away — turning two-step
 * off, removing a passkey, replacing the recovery codes — asks for a step-up
 * first ("Notes: sensitive actions step-up"); the server enforces it, and this
 * page completes the step-up in place and retries.
 */
type Pending = { reason: string; run: () => Promise<void> } | null;

export default function SecurityPage() {
  const t = useT();
  const { ready } = useRequireAuth();
  const [mfa, setMfa] = useState<{ enabled: boolean; remaining: number } | null>(null);
  const [pending, setPending] = useState<Pending>(null);

  const loadMfa = useCallback(async () => {
    const r = await api.get<{ enabled: boolean; remaining: number }>('/mfa/totp/recovery-codes');
    setMfa(r);
  }, []);

  useEffect(() => {
    if (ready) void loadMfa().catch(() => setMfa({ enabled: false, remaining: 0 }));
  }, [ready, loadMfa]);

  /** Run a step-up-gated action; on `step_up_required`, ask, then retry once. */
  const guarded = useCallback(
    async (reason: string, run: () => Promise<void>) => {
      try {
        await run();
      } catch (e) {
        if (e instanceof ApiError && e.code === 'step_up_required') setPending({ reason, run });
        else throw e;
      }
    },
    [],
  );

  if (!ready || !mfa) return <PageLoading />;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('a.sec.title')} />
      {pending && (
        <div className="mb-6">
          <StepUpDialog
            reason={pending.reason}
            onCancel={() => setPending(null)}
            onVerified={() => {
              const p = pending;
              setPending(null);
              void p.run().catch(() => undefined);
            }}
          />
        </div>
      )}
      <div className="space-y-6">
        <ChangePassword />
        <TwoStep mfa={mfa} reload={loadMfa} guarded={guarded} />
        <RecoveryCodes mfa={mfa} reload={loadMfa} guarded={guarded} />
        <Passkeys guarded={guarded} />
        <AntiPhishing />
        <Card icon={ShieldCheck} title={t('a.sec.stepUp.title')} desc={t('a.sec.stepUp.desc')}>
          <p className="rounded-md bg-surface-2 px-3 py-2 text-sm text-text">
            {mfa.enabled ? t('a.sec.stepUp.totp') : t('a.sec.stepUp.password')}
          </p>
        </Card>
        <Link
          href="/settings/devices"
          className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface p-5 transition-colors hover:bg-surface-2"
        >
          <span className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-lg bg-primary/10 text-primary">
              <MonitorSmartphone className="h-5 w-5" aria-hidden />
            </span>
            <span>
              <span className="block font-medium text-text">{t('a.sec.devicesLink')}</span>
              <span className="block text-sm text-muted">{t('a.sec.devicesLinkDesc')}</span>
            </span>
          </span>
          <ChevronRight className="h-5 w-5 text-muted rtl:rotate-180" aria-hidden />
        </Link>
        <Activity />
      </div>
    </div>
  );
}

function Card({
  icon: Icon,
  title,
  desc,
  badge,
  children,
}: {
  icon: typeof Lock;
  title: string;
  desc?: string;
  badge?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="rounded-lg border border-border bg-surface p-5">
      <div className="mb-4 flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-medium text-text">{title}</h2>
            {badge}
          </div>
          {desc && <p className="text-sm text-muted">{desc}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

function Badge({ on, children }: { on: boolean; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-xs font-semibold',
        on ? 'bg-success/12 text-success' : 'bg-surface-2 text-muted',
      )}
    >
      {children}
    </span>
  );
}

function ChangePassword() {
  const t = useT();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api.post('/auth/change-password', { currentPassword: current, newPassword: next });
      setMsg({ ok: true, text: t('a.sec.password.done') });
    } catch (err) {
      setMsg({
        ok: false,
        text: err instanceof ApiError && err.status === 401 ? t('a.sec.password.wrong') : t('a.sec.password.failed'),
      });
    } finally {
      setCurrent('');
      setNext('');
      setBusy(false);
    }
  }

  return (
    <Card icon={Lock} title={t('a.sec.password.title')} desc={t('a.sec.password.desc')}>
      <form onSubmit={submit} className="space-y-4">
        <Field
          label={t('a.field.currentPassword')}
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
        <Field
          label={t('a.field.newPassword')}
          type="password"
          autoComplete="new-password"
          hint={t('a.sec.password.hint')}
          value={next}
          onChange={(e) => setNext(e.target.value)}
          required
        />
        {msg && (
          <p role={msg.ok ? 'status' : 'alert'} className={msg.ok ? 'text-sm text-success' : 'text-sm text-danger'}>
            {msg.text}
          </p>
        )}
        <Button type="submit" loading={busy} disabled={!current || next.length < 10}>
          {t('a.sec.password.submit')}
        </Button>
      </form>
    </Card>
  );
}

type Guarded = (reason: string, run: () => Promise<void>) => Promise<void>;

function TwoStep({
  mfa,
  reload,
  guarded,
}: {
  mfa: { enabled: boolean };
  reload: () => Promise<void>;
  guarded: Guarded;
}) {
  const t = useT();
  const [enrolling, setEnrolling] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function turnOff() {
    setNote(null);
    await guarded(t('a.sec.totp.turnOffReason'), async () => {
      await api.post('/mfa/totp/disable');
      setNote(t('a.sec.totp.turnedOff'));
      await reload();
    });
  }

  return (
    <Card
      icon={Fingerprint}
      title={t('a.sec.totp.title')}
      desc={t('a.sec.totp.desc')}
      badge={<Badge on={mfa.enabled}>{mfa.enabled ? t('a.sec.totp.on') : t('a.sec.totp.off')}</Badge>}
    >
      {codes ? (
        <RecoveryCodesCard
          codes={codes}
          onDone={() => {
            setCodes(null);
            void reload();
          }}
        />
      ) : mfa.enabled ? (
        <div className="space-y-3">
          <p className="flex items-center gap-2 text-sm font-medium text-success">
            <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('a.setup2fa.on')}
          </p>
          <Button variant="outline" size="sm" onClick={() => void turnOff()}>
            {t('a.sec.totp.turnOff')}
          </Button>
        </div>
      ) : enrolling ? (
        <TotpEnrollment
          onEnabled={(c) => {
            setEnrolling(false);
            setCodes(c);
          }}
        />
      ) : (
        <Button variant="outline" onClick={() => setEnrolling(true)}>
          {t('a.sec.totp.setUp')}
        </Button>
      )}
      {note && (
        <p role="status" className="mt-3 text-sm text-muted">
          {note}
        </p>
      )}
    </Card>
  );
}

function RecoveryCodes({
  mfa,
  reload,
  guarded,
}: {
  mfa: { enabled: boolean; remaining: number };
  reload: () => Promise<void>;
  guarded: Guarded;
}) {
  const t = useT();
  const [codes, setCodes] = useState<string[] | null>(null);

  async function regenerate() {
    await guarded(t('a.recovery.regenerateReason'), async () => {
      const r = await api.post<{ recoveryCodes: string[] }>('/mfa/totp/recovery-codes');
      setCodes(r.recoveryCodes);
    });
  }

  return (
    <Card icon={LifeBuoy} title={t('a.sec.recovery.title')} desc={t('a.sec.recovery.desc')}>
      {!mfa.enabled ? (
        <p className="text-sm text-muted">{t('a.recovery.none')}</p>
      ) : codes ? (
        <RecoveryCodesCard
          codes={codes}
          onDone={() => {
            setCodes(null);
            void reload();
          }}
        />
      ) : (
        <div className="space-y-3">
          <p className={cn('text-sm', mfa.remaining <= 3 ? 'text-warning' : 'text-text')}>
            {t('a.recovery.remaining', { count: mfa.remaining })}
            {mfa.remaining <= 3 && <span className="block text-xs">{t('a.recovery.low')}</span>}
          </p>
          <Button variant="outline" size="sm" onClick={() => void regenerate()}>
            {t('a.recovery.regenerate')}
          </Button>
        </div>
      )}
    </Card>
  );
}

interface Passkey {
  id: string;
  createdAt: string;
  transports: string[] | null;
}

function Passkeys({ guarded }: { guarded: Guarded }) {
  const t = useT();
  const f = useFmt();
  const [keys, setKeys] = useState<Passkey[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState(true);

  const load = useCallback(async () => {
    const r = await api.get<{ data: Passkey[] }>('/passkeys');
    setKeys(r.data);
  }, []);

  useEffect(() => {
    setSupported(passkeysSupported());
    void load().catch(() => setKeys([]));
  }, [load]);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      await passkeyRegister();
      await load();
    } catch {
      setError(t('a.setupPw.passkeyFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setError(null);
    await guarded(t('a.sec.passkeys.removeReason'), async () => {
      await api.del(`/passkeys/${id}`);
      await load();
    });
  }

  return (
    <Card icon={KeyRound} title={t('a.sec.passkeys.title')} desc={t('a.sec.passkeys.desc')}>
      <div className="space-y-3">
        {keys === null ? (
          <div className="skeleton h-12 rounded-md" />
        ) : keys.length === 0 ? (
          <p className="text-sm text-muted">{t('a.sec.passkeys.none')}</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {keys.map((k) => (
              <li key={k.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <span className="flex items-center gap-2 text-sm text-text">
                  <KeyRound className="h-4 w-4 text-muted" aria-hidden />
                  {t('a.sec.passkeys.item', { date: f.date(k.createdAt) })}
                </span>
                <Button variant="ghost" size="sm" onClick={() => void remove(k.id)}>
                  <Trash2 className="h-4 w-4 text-danger" aria-hidden /> {t('a.sec.passkeys.remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {supported ? (
          <Button variant="outline" size="sm" loading={busy} onClick={() => void add()}>
            {t('a.sec.passkeys.add')}
          </Button>
        ) : (
          <p className="text-sm text-muted">{t('a.setupPw.passkeyUnsupported')}</p>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </Card>
  );
}

function AntiPhishing() {
  const t = useT();
  const [code, setCode] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api
      .get<{ code: string | null }>('/security/anti-phishing')
      .then((r) => setCode(r.code ?? ''))
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const value = code.trim();
    if (!/^[A-Za-z0-9]{3,16}$/.test(value)) {
      setMsg({ ok: false, text: t('a.sec.antiPhishing.invalid') });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      await api.put('/security/anti-phishing', { code: value });
      setMsg({ ok: true, text: t('a.sec.antiPhishing.saved') });
    } catch {
      setMsg({ ok: false, text: t('a.sec.antiPhishing.invalid') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card icon={MailCheck} title={t('a.sec.antiPhishing.title')} desc={t('a.sec.antiPhishing.desc')}>
      <form onSubmit={save} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex-1">
          <Field
            label={t('a.sec.antiPhishing.label')}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            hint={t('a.sec.antiPhishing.hint')}
            maxLength={16}
            disabled={!loaded}
            dir="ltr"
            className="font-mono tracking-widest"
          />
        </div>
        <Button type="submit" variant="outline" loading={busy} className="sm:mb-6">
          {t('a.sec.antiPhishing.save')}
        </Button>
      </form>
      {msg && (
        <p role={msg.ok ? 'status' : 'alert'} className={cn('mt-2 text-sm', msg.ok ? 'text-success' : 'text-danger')}>
          {msg.text}
        </p>
      )}
    </Card>
  );
}

interface AuditRow {
  id: number | string;
  action: string;
  outcome: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
}

const KNOWN_ACTIONS = new Set([
  'signup', 'login', 'login_locked', 'mfa_challenge', 'mfa_verify', 'passkey_login', 'passkey_registered',
  'passkey_removed', 'refresh_reuse_detected', 'logout', 'password_changed', 'password_reset', 'totp_enabled',
  'totp_disabled', 'recovery_codes_generated', 'recovery_code_used', 'session_revoked', 'step_up',
  'device_trusted', 'device_untrusted', 'device_removed', 'anti_phishing_changed', 'signing_key_rotated',
]);

function Activity() {
  const t = useT();
  const f = useFmt();
  const [limit, setLimit] = useState(20);
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [more, setMore] = useState(false);

  useEffect(() => {
    api
      .get<{ data: AuditRow[]; meta: { hasMore: boolean } }>(`/auth/security/activity?limit=${limit}`)
      .then((r) => {
        setRows(r.data);
        setMore(r.meta?.hasMore ?? false);
      })
      .catch(() => setRows([]));
  }, [limit]);

  const label = (action: string) =>
    t((KNOWN_ACTIONS.has(action) ? `a.act.${action}` : 'a.act.other') as MessageKey);
  const outcome = (o: string) =>
    t((o === 'success' || o === 'failure' ? `a.outcome.${o}` : 'a.outcome.success'));

  return (
    <Card icon={History} title={t('a.sec.activity.title')} desc={t('a.sec.activity.desc')}>
      {rows === null ? (
        <div className="space-y-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-12 rounded-md" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">{t('a.sec.activity.empty')}</p>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((r) => (
            <li key={r.id} className="flex items-start justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-text">{label(r.action)}</p>
                <p className="truncate text-xs text-muted" dir="auto">
                  {f.dateTime(r.createdAt)}
                  {r.ip ? ` · ${r.ip}` : ''}
                </p>
              </div>
              <Badge on={r.outcome === 'success'}>{outcome(r.outcome)}</Badge>
            </li>
          ))}
        </ul>
      )}
      {more && limit < 100 && (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setLimit((n) => Math.min(n + 20, 100))}>
          {t('a.sec.activity.more')}
        </Button>
      )}
    </Card>
  );
}
