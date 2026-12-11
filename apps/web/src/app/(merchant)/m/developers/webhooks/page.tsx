'use client';

import { Suspense, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Eye, Pencil, Plus, RefreshCw, Repeat2, Send, Trash2, Webhook } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useDirection } from '@/lib/direction';
import { isStepUp, useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type EventType, type WebhookDelivery, type WebhookEndpoint } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { StepUpDialog } from '@/components/step-up-dialog';
import { ApiErrorNotice, CodeBlock, CopyValue, DataTable, DateFilter, DateText, LoadMore, Modal, Mono, Notice, Panel, PortalPage, SelectFilter, StatusBadge, Switch, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #29 — webhooks: the endpoints FinFusion tells about payments, refunds,
 * invoices, subscriptions, settlements and disputes, each signed with the
 * endpoint's own secret and retried on a backoff schedule until it answers 2xx
 * — then parked as dead, to be redriven when the server is fixed. Every
 * delivery is logged with each attempt's status, latency and the response, and
 * can be resent. A live endpoint's secret vouches for real payments, so making,
 * revealing or rotating it asks for a step-up.
 *
 * The chosen endpoint is in the address (`?e=<id>`), so its log can be linked.
 */
export default function WebhooksPage() {
  return (
    <Suspense fallback={<RowSkeleton rows={5} />}>
      <Webhooks />
    </Suspense>
  );
}

function Webhooks() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const { mode } = useM();
  const q = useMQ(['webhooks'], (m, md) => merchantApi.webhooks(m, md));
  const types = useMQ(['event-types'], (m) => merchantApi.eventTypes(m));
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ url: string; secret: string } | null>(null);
  const endpoints = (q.data?.data ?? []).filter((e) => e.mode === mode);
  const selected = endpoints.find((e) => e.id === params.get('e')) ?? null;

  return (
    <PortalPage
      title={t('m.wh.title')}
      description={t('m.wh.subtitle')}
      perm="developers:manage"
      actions={
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4" aria-hidden />
          {t('m.wh.new')}
        </Button>
      }
    >
      {types.data && (
        <p className="text-xs text-muted">
          {t('m.wh.policy', {
            attempts: types.data.policy.maxAttempts,
            tolerance: types.data.policy.signatureToleranceSeconds,
          })}
          {types.data.policy.sandboxDaySeconds < 86_400 && mode === 'test' ? ` ${t('m.wh.sandboxClock')}` : ''}
        </p>
      )}
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <RowSkeleton rows={3} />
      ) : endpoints.length === 0 ? (
        <EmptyState icon={Webhook} title={t('m.wh.none')} body={t('m.wh.noneBody')} action={<Button onClick={() => setCreating(true)}>{t('m.wh.new')}</Button>} />
      ) : (
        <ul className="grid gap-3 md:grid-cols-2" aria-label={t('m.wh.title')}>
          {endpoints.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                aria-pressed={selected?.id === e.id}
                onClick={() => router.push(`/m/developers/webhooks?e=${e.id}`)}
                className={cn(
                  'w-full rounded-2xl border bg-surface p-4 text-start shadow-e1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  selected?.id === e.id ? 'border-primary' : 'border-border hover:border-primary/40',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <Mono className="break-all text-sm">{e.url}</Mono>
                  <span className="flex shrink-0 gap-1">
                    <StatusBadge status={e.status === 'disabled' ? 'disabled' : e.health} />
                  </span>
                </div>
                {e.description && (
                  <p className="mt-1 text-sm text-muted">
                    <bdi>{e.description}</bdi>
                  </p>
                )}
                <p className="mt-2 text-xs text-muted">
                  {e.allEvents ? t('m.wh.allEvents') : t('m.wh.eventCount', { count: e.events.length })} · {t('m.wh.last24', { ok: e.last24h.succeeded, pending: e.last24h.pending, dead: e.last24h.dead })}
                </p>
              </button>
            </li>
          ))}
        </ul>
      )}
      {selected && types.data && <EndpointDetail key={selected.id} endpoint={selected} types={types.data.data} onDeleted={() => router.push('/m/developers/webhooks')} />}
      {creating && types.data && (
        <EndpointDialog
          types={types.data.data}
          onClose={() => setCreating(false)}
          onSaved={(e, s) => {
            setCreating(false);
            if (s) setSecret({ url: e.url, secret: s });
            router.push(`/m/developers/webhooks?e=${e.id}`);
          }}
        />
      )}
      {secret && <SecretShown title={t('m.wh.secretNew')} url={secret.url} secret={secret.secret} onClose={() => setSecret(null)} />}
    </PortalPage>
  );
}

function groupTypes(types: EventType[]) {
  const groups = new Map<string, EventType[]>();
  for (const ty of types) {
    const g = ty.type.split('.')[0];
    groups.set(g, [...(groups.get(g) ?? []), ty]);
  }
  return [...groups.entries()];
}

const GROUPS = new Set(['checkout', 'payment', 'refund', 'order', 'customer', 'mandate', 'invoice', 'plan', 'subscription', 'settlement', 'withdrawal', 'dispute']);

function EventPicker({ types, all, chosen, onAll, onChosen }: { types: EventType[]; all: boolean; chosen: string[]; onAll: (v: boolean) => void; onChosen: (v: string[]) => void }) {
  const t = useT();
  const { locale } = useDirection();
  const groups = useMemo(() => groupTypes(types), [types]);
  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{t('m.wh.events')}</legend>
      <Switch checked={all} onChange={onAll} label={t('m.wh.allEventsLabel')} description={t('m.wh.allEventsHint')} />
      {!all && (
        <div className="max-h-72 space-y-3 overflow-y-auto rounded-lg border border-border p-3">
          {groups.map(([g, list]) => {
            const allIn = list.every((x) => chosen.includes(x.type));
            return (
              <div key={g}>
                <label className="flex items-center gap-2 text-sm font-semibold">
                  <input
                    type="checkbox"
                    className="accent-[var(--color-primary)]"
                    checked={allIn}
                    onChange={() => onChosen(allIn ? chosen.filter((c) => !list.some((x) => x.type === c)) : [...new Set([...chosen, ...list.map((x) => x.type)])])}
                  />
                  {GROUPS.has(g) ? t(`m.wh.group.${g}` as MessageKey) : g}
                </label>
                <div className="mt-1 grid gap-1 ps-6 sm:grid-cols-2">
                  {list.map((x) => (
                    <label key={x.type} className="flex items-start gap-2 text-sm" title={locale === 'en' ? x.description : undefined}>
                      <input type="checkbox" className="mt-0.5 accent-[var(--color-primary)]" checked={chosen.includes(x.type)} onChange={() => onChosen(chosen.includes(x.type) ? chosen.filter((c) => c !== x.type) : [...chosen, x.type])} />
                      <Mono className="text-xs">{x.type}</Mono>
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

function EndpointDialog({ types, existing, onClose, onSaved }: { types: EventType[]; existing?: WebhookEndpoint; onClose: () => void; onSaved: (e: WebhookEndpoint, secret?: string) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const [url, setUrl] = useState(existing?.url ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [all, setAll] = useState(existing?.allEvents ?? false);
  const [chosen, setChosen] = useState<string[]>(existing && !existing.allEvents ? existing.events : ['payment.succeeded', 'refund.succeeded']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const urlBad = url !== '' && !/^https?:\/\/[^\s]+$/i.test(url.trim());
  const invalid = url.trim() === '' || urlBad || (!all && chosen.length === 0);

  async function save() {
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      const events = all ? ['*'] : chosen;
      if (existing) {
        const e = await merchantApi.updateWebhook(id!, existing.id, { url: url.trim(), description: description.trim() || null, events });
        await client.invalidateQueries({ queryKey: ['m', id] });
        onSaved(e);
      } else {
        const e = await merchantApi.createWebhook(id!, { url: url.trim(), events, mode, description: description.trim() || undefined });
        await client.invalidateQueries({ queryKey: ['m', id] });
        onSaved(e, e.secret);
      }
    } catch (e) {
      if (isStepUp(e)) setStepUp(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      wide
      title={existing ? t('m.wh.edit') : t('m.wh.new')}
      description={existing ? undefined : mode === 'live' ? t('m.wh.newBodyLive') : t('m.wh.newBodyTest')}
      onClose={onClose}
      busy={busy}
      footer={
        !stepUp && (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void save()} loading={busy} disabled={invalid}>
              {existing ? t('m.common.save') : t('m.wh.create')}
            </Button>
          </>
        )
      }
    >
      {stepUp ? (
        <StepUpDialog
          reason={t('m.wh.stepUp')}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void save();
          }}
        />
      ) : (
        <>
          <Field label={t('m.wh.url')} type="url" dir="ltr" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://shop.example/webhooks/finfusion" error={urlBad ? t('m.wh.urlBad') : null} hint={mode === 'live' ? t('m.wh.urlHintLive') : t('m.wh.urlHintTest')} />
          <Field label={t('m.common.description')} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} hint={t('m.common.optional')} />
          <EventPicker types={types} all={all} chosen={chosen} onAll={setAll} onChosen={setChosen} />
          {!all && chosen.length === 0 && (
            <p className="text-xs text-danger" role="alert">
              {t('m.wh.needEvent')}
            </p>
          )}
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}

function SecretShown({ title, url, secret, onClose }: { title: string; url: string; secret: string; onClose: () => void }) {
  const t = useT();
  return (
    <Modal open title={title} description={<Mono className="break-all">{url}</Mono>} onClose={onClose} footer={<Button onClick={onClose}>{t('m.common.done')}</Button>}>
      <CopyValue label={t('m.wh.signingSecret')} value={secret} secret />
      <Notice tone="warning">{t('m.wh.secretWarn')}</Notice>
    </Modal>
  );
}

type Dialog = null | 'edit' | 'rotate' | 'delete' | 'redrive';

function EndpointDetail({ endpoint: e, types, onDeleted }: { endpoint: WebhookEndpoint; types: EventType[]; onDeleted: () => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [stepUpFor, setStepUpFor] = useState<null | 'reveal'>(null);
  const [status, setStatus] = useState('');
  const [openDelivery, setOpenDelivery] = useState<string | null>(null);
  // Live (M06 §3): a retry landing, or a new delivery, shows without a reload.
  const list = usePaged<WebhookDelivery>((cursor) => merchantApi.deliveries(id!, e.id, { limit: 25, cursor, status: status || undefined }), [id, e.id, status], {
    live: { everyMs: 5000, key: (d) => d.id },
  });

  async function act(name: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await client.invalidateQueries({ queryKey: ['m', id] });
      if (done) setNotice(done);
      void list.reload();
      return true;
    } catch (err) {
      if (isStepUp(err) && name === 'reveal') setStepUpFor('reveal');
      else setError(errorText(err));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function reveal() {
    await act('reveal', async () => {
      const r = await merchantApi.revealWebhookSecret(id!, e.id);
      setRevealed(r.secret);
    });
  }

  const columns: Array<Column<WebhookDelivery>> = [
    { key: 'type', header: t('m.wh.event'), cell: (d) => <Mono className="text-xs">{d.eventType}</Mono> },
    { key: 'status', header: t('m.common.status'), cell: (d) => <StatusBadge status={d.status} /> },
    { key: 'code', header: t('m.wh.response'), cell: (d) => (d.lastStatusCode ? <Mono>{d.lastStatusCode}</Mono> : d.lastError ? <span className="text-xs text-danger line-clamp-1">{d.lastError}</span> : '—'), hideBelow: 'sm' },
    { key: 'tries', header: t('m.sub.attempts'), cell: (d) => <span className="tabular-nums">{d.attempts} / {d.maxAttempts}</span>, hideBelow: 'md' },
    { key: 'kind', header: t('m.wh.kind'), cell: (d) => t(`m.wh.kind.${d.kind}` as MessageKey), hideBelow: 'lg' },
    {
      key: 'when',
      header: t('m.common.date'),
      align: 'end',
      cell: (d) => (
        <button type="button" onClick={() => setOpenDelivery(d.id)} className="rounded text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary" aria-label={t('m.wh.openDelivery', { type: d.eventType })}>
          <DateText iso={d.createdAt} time />
        </button>
      ),
    },
  ];

  return (
    <Panel
      title={t('m.wh.endpoint')}
      description={<Mono className="break-all">{e.url}</Mono>}
      actions={
        <>
          <Button size="sm" variant="outline" onClick={() => void act('test', () => merchantApi.testWebhook(id!, e.id), t('m.wh.tested'))} loading={busy === 'test'} disabled={e.status === 'disabled'}>
            <Send className="h-4 w-4" aria-hidden />
            {t('m.wh.sendTest')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setDialog('edit')}>
            <Pencil className="h-4 w-4" aria-hidden />
            {t('m.common.edit')}
          </Button>
          <Button size="sm" variant="ghost" className="text-danger" onClick={() => setDialog('delete')}>
            <Trash2 className="h-4 w-4" aria-hidden />
            {t('m.common.delete')}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {notice && <Notice tone="success">{notice}</Notice>}
        {error && !dialog && <Notice tone="danger">{error}</Notice>}
        {e.status === 'disabled' && <Notice tone="warning" title={t('m.wh.disabledTitle')}>{e.disabledAt ? <><DateText iso={e.disabledAt} time /> — </> : null}{t('m.wh.disabledBody')}</Notice>}
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-3">
            <Switch
              checked={e.status === 'enabled'}
              onChange={(v) => void act('toggle', () => merchantApi.updateWebhook(id!, e.id, { enabled: v }), v ? t('m.wh.enabled') : t('m.wh.disabledNotice'))}
              disabled={busy !== null}
              label={t('m.wh.enabledLabel')}
              description={t('m.wh.enabledHint')}
            />
            <p className="text-sm text-muted">
              {t('m.wh.health')}: <StatusBadge status={e.health} /> · {t('m.wh.failuresInRow', { count: e.consecutiveFailures })}
            </p>
            <p className="text-xs text-muted">
              {t('m.wh.lastOk')} <DateText iso={e.lastSuccessAt} time /> · {t('m.wh.lastFail')} <DateText iso={e.lastFailureAt} time />
            </p>
            <p className="text-xs text-muted">{e.allEvents ? t('m.wh.allEvents') : e.events.join(', ')}</p>
          </div>
          <div className="space-y-3 rounded-xl border border-border p-3">
            <p className="text-sm font-medium">{t('m.wh.signingSecret')}</p>
            {revealed ? (
              <CopyValue label={t('m.wh.signingSecret')} value={revealed} secret />
            ) : (
              <p className="text-sm">
                <Mono>{e.secretHint}</Mono>
              </p>
            )}
            {e.previousSecretExpiresAt && (
              <p className="text-xs text-muted">
                {t('m.wh.previousUntil')} <DateText iso={e.previousSecretExpiresAt} time />
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {!revealed && (
                <Button size="sm" variant="outline" onClick={() => void reveal()} loading={busy === 'reveal'}>
                  <Eye className="h-4 w-4" aria-hidden />
                  {t('m.wh.reveal')}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => setDialog('rotate')}>
                <RefreshCw className="h-4 w-4" aria-hidden />
                {t('m.wh.rotate')}
              </Button>
            </div>
            {stepUpFor === 'reveal' && (
              <StepUpDialog
                reason={t('m.wh.stepUp')}
                onCancel={() => setStepUpFor(null)}
                onVerified={() => {
                  setStepUpFor(null);
                  void reveal();
                }}
              />
            )}
          </div>
        </div>

        <div>
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <div className="flex items-center gap-2">
              <h3 className="font-display text-sm font-semibold">{t('m.wh.deliveries')}</h3>
              {list.live && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success" title={t('m.wh.liveHint')} data-testid="deliveries-live">
                  <span className="relative flex h-2 w-2" aria-hidden>
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-60 motion-reduce:animate-none" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-success" />
                  </span>
                  {t('m.wh.live')}
                  <span className="sr-only">{t('m.wh.liveHint')}</span>
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <SelectFilter
                label={t('m.common.status')}
                value={status}
                onChange={setStatus}
                options={[{ value: '', label: t('m.common.all') }, ...['succeeded', 'pending', 'dead', 'canceled'].map((s) => ({ value: s, label: t(`m.status.${s}` as MessageKey) }))]}
              />
              <Button size="sm" variant="outline" onClick={() => setDialog('redrive')} disabled={e.status === 'disabled'}>
                <Repeat2 className="h-4 w-4" aria-hidden />
                {t('m.wh.redrive')}
              </Button>
            </div>
          </div>
          <DataTable caption={t('m.wh.deliveries')} columns={columns} rows={list.rows} rowKey={(d) => d.id} loading={list.loading} error={list.error} onRetry={() => void list.reload()} empty={<p className="text-sm text-muted">{t('m.wh.noDeliveries')}</p>} />
          <LoadMore hasMore={list.hasMore} loading={list.loading} onMore={() => void list.more()} shown={list.rows?.length ?? 0} />
        </div>
      </div>

      {dialog === 'edit' && (
        <EndpointDialog
          types={types}
          existing={e}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            setNotice(t('m.wh.saved'));
          }}
        />
      )}
      {dialog === 'rotate' && (
        <RotateSecret
          endpoint={e}
          onClose={() => setDialog(null)}
          onRotated={(s) => {
            setDialog(null);
            setRevealed(s);
            setNotice(t('m.wh.rotated'));
          }}
        />
      )}
      {dialog === 'redrive' && (
        <Redrive
          busy={busy === 'redrive'}
          error={error}
          onClose={() => {
            setDialog(null);
            setError(null);
          }}
          onSubmit={async (since) => {
            let queued = 0;
            const ok = await act('redrive', async () => {
              queued = (await merchantApi.redriveWebhook(id!, e.id, { since })).queued;
            });
            if (ok) {
              setDialog(null);
              setNotice(t('m.wh.redriven', { count: queued }));
            }
          }}
        />
      )}
      <Modal
        open={dialog === 'delete'}
        title={t('m.wh.deleteTitle')}
        description={t('m.wh.deleteBody')}
        onClose={() => setDialog(null)}
        busy={busy === 'delete'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog(null)} disabled={busy === 'delete'}>
              {t('m.common.cancel')}
            </Button>
            <Button
              variant="destructive"
              loading={busy === 'delete'}
              onClick={() => {
                void act('delete', () => merchantApi.deleteWebhook(id!, e.id)).then((ok) => {
                  if (ok) onDeleted();
                });
              }}
            >
              {t('m.common.delete')}
            </Button>
          </>
        }
      >
        {error && dialog === 'delete' && <Notice tone="danger">{error}</Notice>}
      </Modal>
      {openDelivery && <DeliveryDialog deliveryId={openDelivery} onClose={() => setOpenDelivery(null)} onResent={() => void list.reload()} />}
    </Panel>
  );
}

function RotateSecret({ endpoint, onClose, onRotated }: { endpoint: WebhookEndpoint; onClose: () => void; onRotated: (secret: string) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const [grace, setGrace] = useState('24');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const bad = !/^\d{1,2}$/.test(grace) || Number(grace) > 72;

  async function rotate() {
    if (bad) return;
    setBusy(true);
    setError(null);
    try {
      const r = await merchantApi.rotateWebhookSecret(id!, endpoint.id, { graceHours: Number(grace) });
      await client.invalidateQueries({ queryKey: ['m', id] });
      onRotated(r.secret);
    } catch (e) {
      if (isStepUp(e)) setStepUp(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('m.wh.rotateTitle')}
      description={t('m.wh.rotateBody')}
      onClose={onClose}
      busy={busy}
      footer={
        !stepUp && (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void rotate()} loading={busy} disabled={bad}>
              {t('m.wh.rotate')}
            </Button>
          </>
        )
      }
    >
      {stepUp ? (
        <StepUpDialog
          reason={t('m.wh.stepUp')}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void rotate();
          }}
        />
      ) : (
        <>
          <Field label={t('m.keys.grace')} inputMode="numeric" dir="ltr" value={grace} onChange={(e) => setGrace(e.target.value.trim())} error={bad ? t('m.keys.graceBad') : null} hint={t('m.wh.graceHint')} />
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}

function Redrive({ busy, error, onClose, onSubmit }: { busy: boolean; error: string | null; onClose: () => void; onSubmit: (since?: string) => Promise<void> }) {
  const t = useT();
  const [day, setDay] = useState('');
  return (
    <Modal
      open
      title={t('m.wh.redriveTitle')}
      description={t('m.wh.redriveBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button onClick={() => void onSubmit(day ? new Date(`${day}T00:00:00`).toISOString() : undefined)} loading={busy}>
            {t('m.wh.redrive')}
          </Button>
        </>
      }
    >
      <DateFilter label={t('m.wh.since')} value={day} onChange={setDay} />
      <p className="text-xs text-muted">{t('m.wh.sinceHint')}</p>
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}

function pretty(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function DeliveryDialog({ deliveryId, onClose, onResent }: { deliveryId: string; onClose: () => void; onResent: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id } = useM();
  const q = useMQ(['delivery', deliveryId], (m) => merchantApi.delivery(m, deliveryId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const d = q.data;

  async function resend() {
    setBusy(true);
    setError(null);
    try {
      await merchantApi.resendDelivery(id!, deliveryId);
      setDone(true);
      onResent();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open wide title={d ? d.eventType : t('m.wh.delivery')} onClose={onClose} busy={busy}>
      {q.error ? (
        <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />
      ) : !d ? (
        <RowSkeleton rows={4} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge status={d.status} />
              <span className="text-muted">{t(`m.wh.kind.${d.kind}` as MessageKey)}</span>
              {d.deliveredAt && (
                <span className="text-muted">
                  · {t('m.wh.deliveredAt')} <DateText iso={d.deliveredAt} time />
                </span>
              )}
            </span>
            <Button size="sm" variant="outline" onClick={() => void resend()} loading={busy} disabled={done}>
              <Send className="h-4 w-4" aria-hidden />
              {done ? t('m.wh.resent') : t('m.wh.resend')}
            </Button>
          </div>
          <CodeBlock label={t('m.wh.payload')} code={pretty(d.request.body)} />
          <h3 className="font-display text-sm font-semibold">{t('m.wh.attempts')}</h3>
          {d.attemptLog.length === 0 ? (
            <p className="text-sm text-muted">{d.nextAttemptAt ? <>{t('m.wh.firstAttempt')} <DateText iso={d.nextAttemptAt} time /></> : t('m.wh.noAttempts')}</p>
          ) : (
            <ol className="space-y-2">
              {d.attemptLog.map((a) => (
                <li key={a.attempt} className="rounded-lg border border-border p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{t('m.wh.attemptN', { n: a.attempt })}</span>
                    <span className="text-xs text-muted">
                      <DateText iso={a.startedAt} time /> · <bdi dir="ltr">{a.latencyMs} ms</bdi>
                    </span>
                  </div>
                  <p className={cn('mt-1', a.statusCode && a.statusCode < 300 ? 'text-success' : 'text-danger')}>
                    {a.statusCode ? <Mono>HTTP {a.statusCode}</Mono> : <bdi>{a.error ?? '—'}</bdi>}
                  </p>
                  {a.responseBody && (
                    <pre dir="ltr" className="mt-2 max-h-32 overflow-auto rounded bg-surface-2 p-2 text-xs" tabIndex={0}>
                      {a.responseBody}
                    </pre>
                  )}
                </li>
              ))}
            </ol>
          )}
          {d.nextAttemptAt && d.status === 'pending' && d.attemptLog.length > 0 && (
            <p className="text-xs text-muted">
              {t('m.wh.nextAttempt')} <DateText iso={d.nextAttemptAt} time />
            </p>
          )}
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}
