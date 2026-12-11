'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CreditCard, FlaskConical, Play, Send, Trash, XCircle } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { ApiError } from '@/lib/api';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type MerchantEvent, type Method } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { CodeBlock, DateText, LinkButton, Mono, Notice, Panel, PortalPage, SelectField, StatusBadge, Tabs } from '@/components/merchant/ui';

/**
 * Screen #31 — the sandbox playground: try the integration without writing
 * any. Make a test payment end to end (create the session, pay it with the
 * outcome chosen — approved, declined, or a 3-D Secure challenge and its
 * answer), send a test webhook to an endpoint, and read the events the
 * account has raised — every request and response laid out as the API sees it.
 *
 * Everything here is test mode: no money moves, and the calls are the same
 * ones a real integration makes.
 */

interface Step {
  label: string;
  request: string;
  response: string;
  ok: boolean;
  ms: number;
}

type Outcome = 'succeed' | 'decline' | 'three_ds';

function json(v: unknown): string {
  return JSON.stringify(v, null, 2);
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ok: boolean; value: T | null; error: unknown; ms: number }> {
  const start = performance.now();
  try {
    const value = await fn();
    return { ok: true, value, error: null, ms: Math.round(performance.now() - start) };
  } catch (error) {
    return { ok: false, value: null, error, ms: Math.round(performance.now() - start) };
  }
}

function errorBody(e: unknown): string {
  if (e instanceof ApiError) return json({ error: { status: e.status, code: e.code, message: e.message } });
  return json({ error: String(e) });
}

export default function SandboxPage() {
  const t = useT();
  const { mode } = useM();
  const [tab, setTab] = useState<'payment' | 'webhook' | 'events'>('payment');

  return (
    <PortalPage title={t('m.sandbox.title')} description={t('m.sandbox.subtitle')} perm="developers:manage">
      {mode !== 'test' ? (
        <Notice tone="warning" title={t('m.sandbox.testOnly')}>
          {t('m.sandbox.testOnlyBody')}
        </Notice>
      ) : (
        <>
          <Tabs
            label={t('m.sandbox.title')}
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'payment', label: t('m.sandbox.tab.payment') },
              { id: 'webhook', label: t('m.sandbox.tab.webhook') },
              { id: 'events', label: t('m.sandbox.tab.events') },
            ]}
          />
          {tab === 'payment' && <PaymentLab />}
          {tab === 'webhook' && <WebhookLab />}
          {tab === 'events' && <EventsLab />}
          <Panel title={t('m.sandbox.more')}>
            <div className="flex flex-wrap gap-2">
              <LinkButton href="/m/settlements" variant="outline">
                {t('m.settle.runNow')}
              </LinkButton>
              <LinkButton href="/m/disputes" variant="outline">
                {t('m.disp.openTest')}
              </LinkButton>
              <LinkButton href="/m/subscriptions" variant="outline">
                {t('m.sub.advance')}
              </LinkButton>
              <LinkButton href="/m/pos" variant="outline">
                {t('m.pos.simTitle')}
              </LinkButton>
            </div>
          </Panel>
        </>
      )}
    </PortalPage>
  );
}

function StepLog({ steps, onClear }: { steps: Step[]; onClear: () => void }) {
  const t = useT();
  if (steps.length === 0) return <p className="text-sm text-muted">{t('m.sandbox.noSteps')}</p>;
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Button size="sm" variant="ghost" onClick={onClear}>
          <Trash className="h-4 w-4" aria-hidden />
          {t('m.sandbox.clear')}
        </Button>
      </div>
      <ol className="space-y-4" aria-live="polite">
        {steps.map((s, i) => (
          <li key={i} className="space-y-2">
            <p className="flex items-center gap-2 text-sm font-semibold">
              {s.ok ? <CheckCircle2 className="h-4 w-4 text-success" aria-hidden /> : <XCircle className="h-4 w-4 text-danger" aria-hidden />}
              <span>
                {i + 1}. <Mono>{s.label}</Mono>
              </span>
              <span className="text-xs font-normal text-muted">
                <bdi dir="ltr">{s.ms} ms</bdi>
              </span>
            </p>
            <div className="grid gap-2 lg:grid-cols-2">
              <CodeBlock label={t('m.sandbox.request')} code={s.request} />
              <CodeBlock label={t('m.sandbox.response')} code={s.response} />
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function PaymentLab() {
  const t = useT();
  const client = useQueryClient();
  const { id, merchant } = useM();
  const asset = merchant?.defaultAsset ?? 'PKR';
  const [amount, setAmount] = useState('1500.00');
  const [method, setMethod] = useState<Method>('card');
  const [outcome, setOutcome] = useState<Outcome>('succeed');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [paymentId, setPaymentId] = useState<string | null>(null);
  const bad = !/^\d{1,9}(\.\d{1,2})?$/.test(amount) || !/[1-9]/.test(amount);
  const push = (s: Step) => setSteps((prev) => [...prev, s]);

  async function run() {
    if (bad) return;
    setBusy(true);
    setChallenge(null);
    setPaymentId(null);
    const body = { amount, asset, description: t('m.sandbox.title'), orderReference: `sandbox-${Date.now().toString(36)}` };
    const created = await timed(() => merchantApi.createSession(id!, 'test', body));
    push({ label: `POST /merchants/:id/checkout/sessions?mode=test`, request: json(body), response: created.ok ? json(created.value) : errorBody(created.error), ok: created.ok, ms: created.ms });
    if (!created.ok || !created.value) {
      setBusy(false);
      return;
    }
    const sessionId = created.value.id;
    const payBody = { method, outcome, email: email.trim() || undefined };
    const paid = await timed(() => merchantApi.testPay(sessionId, payBody));
    push({ label: `POST /checkout/sessions/${sessionId.slice(0, 8)}…/test-pay`, request: json(payBody), response: paid.ok ? json(paid.value) : errorBody(paid.error), ok: paid.ok, ms: paid.ms });
    if (paid.ok && paid.value) {
      if (outcome === 'three_ds') setChallenge(sessionId);
      if (paid.value.payment) setPaymentId(paid.value.payment.id);
    }
    await client.invalidateQueries({ queryKey: ['m', id] });
    setBusy(false);
  }

  async function answer(decision: 'approve' | 'deny') {
    if (!challenge) return;
    setBusy(true);
    const reqBody = decision === 'approve' ? { code: '424242' } : { decision: 'deny' as const };
    const r = await timed(() => merchantApi.testConfirm(challenge, reqBody));
    push({ label: `POST /checkout/sessions/${challenge.slice(0, 8)}…/test-confirm`, request: json(reqBody), response: r.ok ? json(r.value) : errorBody(r.error), ok: r.ok, ms: r.ms });
    if (r.ok && r.value?.payment) setPaymentId(r.value.payment.id);
    setChallenge(null);
    await client.invalidateQueries({ queryKey: ['m', id] });
    setBusy(false);
  }

  return (
    <div className="grid gap-6 xl:grid-cols-[22rem_1fr]">
      <Panel title={t('m.sandbox.payTitle')} description={t('m.sandbox.payBody')}>
        <div className="space-y-4">
          <Field label={t('m.checkout.amount', { asset })} inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value.trim())} error={bad ? t('m.refund.malformed') : null} />
          <SelectField label={t('m.common.method')} value={method} onChange={(e) => setMethod(e.target.value as Method)} options={(['card', 'wallet'] as const).map((m) => ({ value: m, label: t(`m.method.${m}` as MessageKey) }))} />
          <fieldset>
            <legend className="mb-2 text-sm font-medium">{t('m.sandbox.outcome')}</legend>
            <div className="grid gap-2">
              {(['succeed', 'decline', 'three_ds'] as const).map((o) => (
                <label key={o} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm', outcome === o ? 'border-primary bg-primary/5' : 'border-border', o === 'three_ds' && method !== 'card' && 'cursor-not-allowed opacity-50')}>
                  <input type="radio" name="outcome" className="mt-0.5 accent-[var(--color-primary)]" checked={outcome === o} disabled={o === 'three_ds' && method !== 'card'} onChange={() => setOutcome(o)} />
                  <span>
                    <span className="block font-medium">{t(`m.sandbox.outcome.${o}` as MessageKey)}</span>
                    <span className="block text-xs text-muted">{t(`m.sandbox.outcomeHint.${o}` as MessageKey)}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <Field label={t('m.sandbox.email')} type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} hint={t('m.sandbox.emailHint')} />
          <Button className="w-full" onClick={() => void run()} loading={busy && !challenge} disabled={bad || busy}>
            <Play className="h-4 w-4" aria-hidden />
            {t('m.sandbox.run')}
          </Button>
          {challenge && (
            <Notice tone="info" title={t('m.sandbox.challenge')}>
              <p>{t('m.sandbox.challengeBody')}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void answer('approve')} loading={busy}>
                  {t('m.sandbox.approve')}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void answer('deny')} disabled={busy}>
                  {t('m.sandbox.deny')}
                </Button>
              </div>
            </Notice>
          )}
          {paymentId && (
            <LinkButton href={`/m/payments/${paymentId}`} variant="outline" className="w-full">
              <CreditCard className="h-4 w-4" aria-hidden />
              {t('m.sandbox.openPayment')}
            </LinkButton>
          )}
        </div>
      </Panel>
      <Panel title={t('m.sandbox.log')}>
        <StepLog steps={steps} onClear={() => setSteps([])} />
      </Panel>
    </div>
  );
}

function WebhookLab() {
  const t = useT();
  const { id } = useM();
  const endpoints = useMQ(['webhooks'], (m, md) => merchantApi.webhooks(m, md));
  const test = (endpoints.data?.data ?? []).filter((e) => e.mode === 'test' && e.status === 'enabled');
  const [endpointId, setEndpointId] = useState('');
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const chosen = test.find((e) => e.id === endpointId) ?? test[0];

  async function send() {
    if (!chosen) return;
    setBusy(true);
    const r = await timed(() => merchantApi.testWebhook(id!, chosen.id));
    setSteps((prev) => [...prev, { label: `POST /merchants/:id/webhooks/${chosen.id.slice(0, 8)}…/test`, request: json({ endpoint: chosen.url }), response: r.ok ? json(r.value) : errorBody(r.error), ok: r.ok && r.value?.status === 'succeeded', ms: r.ms }]);
    setBusy(false);
  }

  if (endpoints.data && test.length === 0) {
    return (
      <Notice tone="info" title={t('m.sandbox.noEndpoint')} action={<LinkButton href="/m/developers/webhooks">{t('m.wh.new')}</LinkButton>}>
        {t('m.sandbox.noEndpointBody')}
      </Notice>
    );
  }

  return (
    <div className="grid gap-6 xl:grid-cols-[22rem_1fr]">
      <Panel title={t('m.sandbox.whTitle')} description={t('m.sandbox.whBody')}>
        <div className="space-y-4">
          {test.length > 1 && <SelectField label={t('m.wh.endpoint')} value={chosen?.id ?? ''} onChange={(e) => setEndpointId(e.target.value)} options={test.map((e) => ({ value: e.id, label: e.url }))} />}
          {chosen && (
            <p className="text-sm">
              <Mono className="break-all">{chosen.url}</Mono>
            </p>
          )}
          <Button className="w-full" onClick={() => void send()} loading={busy} disabled={!chosen}>
            <Send className="h-4 w-4" aria-hidden />
            {t('m.wh.sendTest')}
          </Button>
        </div>
      </Panel>
      <Panel title={t('m.sandbox.log')}>
        <StepLog steps={steps} onClear={() => setSteps([])} />
      </Panel>
    </div>
  );
}

function EventsLab() {
  const t = useT();
  const events = useMQ(['events', 'sandbox'], (m) => merchantApi.events(m, 'test', { limit: 30 }));
  const [open, setOpen] = useState<MerchantEvent | null>(null);
  return (
    <div className="grid gap-6 xl:grid-cols-[1fr_1fr]">
      <Panel
        title={t('m.sandbox.eventsTitle')}
        description={t('m.sandbox.eventsBody')}
        actions={
          <Button size="sm" variant="ghost" onClick={() => void events.refetch()} loading={events.isFetching}>
            {t('m.common.refresh')}
          </Button>
        }
      >
        {(events.data?.data ?? []).length === 0 ? (
          <p className="text-sm text-muted">{t('m.sandbox.noEvents')}</p>
        ) : (
          <ul className="divide-y divide-border">
            {(events.data?.data ?? []).map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => setOpen(e)}
                  aria-pressed={open?.id === e.id}
                  className={cn('flex w-full items-center justify-between gap-2 px-2 py-2 text-start hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary', open?.id === e.id && 'bg-primary/5')}
                >
                  <span className="min-w-0">
                    <Mono className="text-sm">{e.type}</Mono>
                    <span className="block text-xs text-muted">
                      <DateText iso={e.createdAt} time />
                    </span>
                  </span>
                  <span className="flex shrink-0 gap-1 text-xs">
                    {e.deliveries.succeeded > 0 && <StatusBadge status="succeeded" />}
                    {e.deliveries.pending > 0 && <StatusBadge status="pending" />}
                    {e.deliveries.dead > 0 && <StatusBadge status="dead" />}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <Panel title={open ? open.type : t('m.sandbox.pickEvent')}>
        {open ? (
          <CodeBlock label={t('m.sandbox.eventBody')} code={json({ id: open.id, type: open.type, mode: open.mode, objectId: open.objectId, createdAt: open.createdAt, data: open.data })} />
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted">
            <FlaskConical className="h-4 w-4" aria-hidden />
            {t('m.sandbox.pickEventBody')}
          </p>
        )}
      </Panel>
    </div>
  );
}
