'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { Monitor, Trash2, ShieldCheck, LogOut } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { api, getAccessToken } from '@/lib/api';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';

interface Session {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
}
interface Device {
  id: string;
  name: string | null;
  trusted: boolean;
  lastSeenAt: string;
}

/** The session this browser is using — the `sid` claim of its access token. */
function currentSessionId(): string | null {
  const token = getAccessToken();
  if (!token) return null;
  try {
    const [, payload] = token.split('.');
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { sid?: unknown };
    return typeof claims.sid === 'string' ? claims.sid : null;
  } catch {
    return null;
  }
}

/** "Chrome on Windows" from a user agent, which is what a person recognises. */
function describeAgent(ua: string | null): string | null {
  if (!ua) return null;
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /Dart|okhttp/i.test(ua) ? 'FinFusion' : null;
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : null;
  if (browser && os) return `${browser} · ${os}`;
  return browser ?? os ?? (ua.length > 32 ? `${ua.slice(0, 32)}…` : ua);
}

/**
 * Web #107 — Devices & sessions: every signed-in session (with this one marked)
 * and every known device, with sign-out, trust and removal. A trusted device is
 * one that skips the second step of a two-step sign-in ("remember this device").
 */
export default function DevicesPage() {
  const t = useT();
  const { ready } = useRequireAuth();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mine = useMemo(() => (ready ? currentSessionId() : null), [ready]);

  const load = useCallback(async () => {
    try {
      const [s, d] = await Promise.all([
        api.get<{ data: Session[] }>('/auth/sessions'),
        api.get<{ data: Device[] }>('/devices'),
      ]);
      setSessions(s.data);
      setDevices(d.data);
    } catch {
      setError(t('a.dev.failed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  async function act(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
    } catch {
      setError(t('a.dev.failed'));
    }
  }

  const revokeSession = (id: string) =>
    act(async () => {
      await api.del(`/auth/sessions/${id}`);
      setSessions((prev) => prev.filter((x) => x.id !== id));
    });
  const revokeOthers = () =>
    act(async () => {
      const others = sessions.filter((s) => s.id !== mine);
      for (const s of others) await api.del(`/auth/sessions/${s.id}`);
      setSessions((prev) => prev.filter((x) => x.id === mine));
    });
  const removeDevice = (id: string) =>
    act(async () => {
      await api.del(`/devices/${id}`);
      setDevices((prev) => prev.filter((x) => x.id !== id));
    });
  const toggleTrust = (d: Device) =>
    act(async () => {
      await api.patch(`/devices/${d.id}/trust`, { trusted: !d.trusted });
      setDevices((prev) => prev.map((x) => (x.id === d.id ? { ...x, trusted: !x.trusted } : x)));
    });

  const ago = (iso: string): string => {
    const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (m < 1) return t('a.when.now');
    if (m < 60) return t('a.when.minutes', { n: m });
    const h = Math.floor(m / 60);
    if (h < 24) return t('a.when.hours', { n: h });
    return t('a.when.days', { n: Math.floor(h / 24) });
  };

  if (!ready) return <PageLoading />;

  // This session first, then the most recently active.
  const ordered = [...sessions].sort((a, b) =>
    a.id === mine ? -1 : b.id === mine ? 1 : new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime(),
  );
  const othersCount = sessions.filter((s) => s.id !== mine).length;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('a.dev.title')} />
      {error && (
        <p role="alert" className="mb-4 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      <section className="space-y-3" aria-labelledby="sessions-h">
        <div className="flex items-center justify-between gap-3">
          <h2 id="sessions-h" className="text-sm font-semibold text-muted">
            {t('a.dev.sessions')}
          </h2>
          {othersCount > 0 && (
            <Button variant="ghost" size="sm" onClick={() => void revokeOthers()}>
              <LogOut className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t('a.dev.revokeOthers')}
            </Button>
          )}
        </div>
        {loading ? (
          <SkeletonRows />
        ) : ordered.length === 0 ? (
          <Empty text={t('a.dev.noSessions')} />
        ) : (
          ordered.map((s, i) => (
            <Row key={s.id} index={i} highlight={s.id === mine}>
              <div className="flex min-w-0 items-center gap-3">
                <IconTile>
                  <Monitor className="h-5 w-5" aria-hidden />
                </IconTile>
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-text">
                    <span dir="auto">{describeAgent(s.userAgent) ?? t('a.dev.unknownDevice')}</span>
                    {s.id === mine && (
                      <span className="rounded-full bg-primary/12 px-2 py-0.5 text-xs font-semibold text-primary">
                        {t('a.dev.thisDevice')}
                      </span>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted">
                    <span dir="ltr">{s.ip ?? t('a.dev.unknownIp')}</span> · {t('a.dev.lastActive', { when: ago(s.lastSeenAt) })}
                  </p>
                </div>
              </div>
              {s.id !== mine && (
                <Button variant="ghost" size="sm" onClick={() => void revokeSession(s.id)}>
                  {t('a.dev.revoke')}
                </Button>
              )}
            </Row>
          ))
        )}
      </section>

      <section className="mt-8 space-y-3" aria-labelledby="devices-h">
        <h2 id="devices-h" className="text-sm font-semibold text-muted">
          {t('a.dev.devices')}
        </h2>
        {loading ? (
          <SkeletonRows />
        ) : devices.length === 0 ? (
          <Empty text={t('a.dev.noDevices')} />
        ) : (
          devices.map((d, i) => (
            <Row key={d.id} index={i}>
              <div className="flex min-w-0 items-center gap-3">
                <IconTile>
                  <Monitor className="h-5 w-5" aria-hidden />
                </IconTile>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-text" dir="auto">
                    {d.name ?? t('a.dev.device')}
                  </p>
                  <p className="text-xs text-muted">
                    {d.trusted ? t('a.dev.trusted') : t('a.dev.untrusted')} · {t('a.dev.lastActive', { when: ago(d.lastSeenAt) })}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="sm" onClick={() => void toggleTrust(d)}>
                  <ShieldCheck className={d.trusted ? 'h-4 w-4 text-success' : 'h-4 w-4'} aria-hidden />
                  {d.trusted ? t('a.dev.untrust') : t('a.dev.trust')}
                </Button>
                <Button variant="ghost" size="icon" aria-label={t('a.dev.remove')} onClick={() => void removeDevice(d.id)}>
                  <Trash2 className="h-4 w-4 text-danger" aria-hidden />
                </Button>
              </div>
            </Row>
          ))
        )}
      </section>
    </div>
  );
}

function Row({ children, index, highlight }: { children: React.ReactNode; index: number; highlight?: boolean }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.04 }}
      className={cn(
        'flex items-center justify-between gap-3 rounded-lg border bg-surface px-4 py-3',
        highlight ? 'border-primary/40' : 'border-border',
      )}
    >
      {children}
    </motion.div>
  );
}
function IconTile({ children }: { children: React.ReactNode }) {
  return <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-surface-2 text-muted">{children}</span>;
}
function Empty({ text }: { text: string }) {
  return <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted">{text}</p>;
}
function SkeletonRows() {
  return (
    <div className="space-y-3">
      {[0, 1].map((i) => (
        <div key={i} className="skeleton h-16 rounded-lg" />
      ))}
    </div>
  );
}
