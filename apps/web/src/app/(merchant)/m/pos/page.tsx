'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, CreditCard, Delete, Expand, Loader2, QrCode, ReceiptText, Smartphone, TimerOff, Wallet, XCircle } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { ApiError } from '@/lib/api';
import { useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type CheckoutSession, type PaymentLink } from '@/lib/merchant-api';
import { chargeable, cleanAmount, pressKey } from '@/lib/pos';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { QrDisplay } from '@/components/pay/qr-display';
import { ApiErrorNotice, LinkButton, Money, Notice, Panel, PortalPage, SelectField, Tabs, useErrorText } from '@/components/merchant/ui';

/**
 * Screen #13 — the point of sale, made for a phone or tablet on the counter.
 *
 * - **Charge** (dynamic QR): the cashier keys the amount, the till shows a QR
 *   code for a fifteen-minute checkout, the customer scans and pays on their
 *   phone, and the till — polling, as the API says it should — turns green.
 *   Calling a sale off closes the code, so it cannot be paid later by mistake.
 * - **Counter QR** (static): a standing code from Payment links that the
 *   customer scans and types the amount into, for a stall with no till.
 *
 * Tap-to-phone is simulated in test mode — a phone browser cannot read a card,
 * so the buttons stand in for the tap and run the same payment path. Live mode
 * takes the QR; the buttons are not there.
 */

const TERMINAL: ReadonlyArray<CheckoutSession['status']> = ['completed', 'expired', 'canceled'];
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'back'] as const;

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export default function PosPage() {
  const t = useT();
  const [tab, setTab] = useState<'charge' | 'counter'>('charge');
  return (
    <PortalPage title={t('m.pos.title')} description={t('m.pos.subtitle')} perm="pos:operate" actions={<LinkButton href="/m/pos/history" variant="outline">{t('m.nav.posHistory')}</LinkButton>}>
      <Tabs
        label={t('m.pos.title')}
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'charge', label: t('m.pos.tab.charge') },
          { id: 'counter', label: t('m.pos.tab.counter') },
        ]}
      />
      {tab === 'charge' ? <Charge /> : <CounterQr />}
    </PortalPage>
  );
}

function Charge() {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode, merchant } = useM();
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState<CheckoutSession | null>(null);
  const asset = merchant?.defaultAsset ?? '';
  const valid = chargeable(amount);

  async function charge(e?: React.FormEvent) {
    e?.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      setSession(await merchantApi.posSession(id!, mode, { amount, asset, reference: reference.trim() || undefined }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function newSale() {
    setSession(null);
    setAmount('');
    setReference('');
    setError(null);
  }

  if (session) return <Waiting initial={session} onNewSale={newSale} onRetry={() => { setSession(null); void charge(); }} />;

  return (
    <form onSubmit={(e) => void charge(e)} className="mx-auto grid max-w-3xl gap-6 md:grid-cols-[1fr_17rem]">
      <Panel>
        <label htmlFor="pos-amount" className="block text-sm font-medium text-muted">
          {t('m.pos.amount', { asset })}
        </label>
        <input
          id="pos-amount"
          dir="ltr"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(e) => setAmount(cleanAmount(e.target.value))}
          placeholder="0.00"
          className="mt-2 w-full bg-transparent text-center font-display text-5xl font-bold tabular-nums outline-none placeholder:text-muted/50 focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-primary"
          aria-describedby="pos-amount-hint"
        />
        <p id="pos-amount-hint" className="mt-1 text-center text-xs text-muted">
          {asset}
        </p>
        {/* The keypad is laid out like a phone's in every language: digits do not mirror. */}
        <div dir="ltr" className="mt-5 grid grid-cols-3 gap-2" role="group" aria-label={t('m.pos.keypad')}>
          {KEYS.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setAmount((a) => pressKey(a, k))}
              aria-label={k === 'back' ? t('m.pos.backspace') : k === '.' ? t('m.pos.point') : k}
              className="grid h-14 place-items-center rounded-xl border border-border bg-surface-2/50 font-display text-2xl font-semibold transition-colors hover:bg-surface-2 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              {k === 'back' ? <Delete className="h-6 w-6" aria-hidden /> : k}
            </button>
          ))}
        </div>
      </Panel>
      <div className="space-y-4">
        <Field label={t('m.pos.reference')} value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} dir="ltr" hint={t('m.pos.referenceHint')} />
        {error && <Notice tone="danger">{error}</Notice>}
        <Button type="submit" size="lg" className="h-14 w-full text-base" loading={busy} disabled={!valid}>
          <QrCode className="h-5 w-5" aria-hidden />
          {valid ? t('m.pos.charge', { amount, asset }) : t('m.pos.chargeEmpty')}
        </Button>
        <Button type="button" variant="ghost" className="w-full" onClick={() => setAmount('')} disabled={!amount}>
          {t('m.pos.clear')}
        </Button>
        <p className="text-xs text-muted">{t('m.pos.howItWorks')}</p>
      </div>
    </form>
  );
}

function Waiting({ initial, onNewSale, onRetry }: { initial: CheckoutSession; onNewSale: () => void; onRetry: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const { id, mode } = useM();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const q = useMQ(['pos', initial.id], (m, md) => merchantApi.posStatus(m, md, initial.id), {
    initialData: initial,
    refetchInterval: (query) => (query.state.data && TERMINAL.includes(query.state.data.status) ? false : 2000),
  });
  const s = q.data ?? initial;
  const done = TERMINAL.includes(s.status);
  const now = useNow(!done);
  const left = Math.max(0, Math.round((Date.parse(s.expiresAt) - now) / 1000));
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  const fullRef = useRef<HTMLDivElement>(null);

  async function callOff() {
    setBusy('cancel');
    setNote(null);
    try {
      await merchantApi.posCancel(id!, mode, s.id);
      await q.refetch();
    } catch (e) {
      setNote({ tone: 'danger', text: errorText(e) });
    } finally {
      setBusy(null);
    }
  }

  async function simulate(kind: 'card' | 'card-decline' | 'wallet') {
    setBusy(kind);
    setNote(null);
    try {
      await merchantApi.testPay(s.id, { method: kind === 'wallet' ? 'wallet' : 'card', outcome: kind === 'card-decline' ? 'decline' : 'succeed' });
    } catch (e) {
      // A decline is the answer asked for, not a fault of the till.
      if (e instanceof ApiError && kind === 'card-decline') setNote({ tone: 'info', text: t('m.pos.declinedAsAsked') });
      else setNote({ tone: 'danger', text: errorText(e) });
    } finally {
      setBusy(null);
      await q.refetch();
    }
  }

  if (s.status === 'completed') {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-success/30 bg-success/8 p-8 text-center" role="status">
        <CheckCircle2 className="mx-auto h-16 w-16 text-success" aria-hidden />
        <h2 className="mt-4 font-display text-2xl font-bold">{t('m.pos.paid')}</h2>
        <p className="mt-2 text-3xl font-bold">
          <Money value={s.amount} asset={s.asset} strong />
        </p>
        {s.orderReference && <p className="mt-2 text-sm text-muted">{t('m.pos.refShown', { ref: s.orderReference })}</p>}
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Button size="lg" onClick={onNewSale}>
            {t('m.pos.newSale')}
          </Button>
          {s.paymentId && (
            <LinkButton href={`/m/payments/${s.paymentId}`} variant="outline" size="md">
              <ReceiptText className="h-4 w-4" aria-hidden />
              {t('m.pos.receipt')}
            </LinkButton>
          )}
        </div>
      </div>
    );
  }

  if (done) {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-border bg-surface p-8 text-center" role="status">
        <TimerOff className="mx-auto h-14 w-14 text-muted" aria-hidden />
        <h2 className="mt-4 font-display text-xl font-bold">{t('m.pos.closed')}</h2>
        <p className="mt-1 text-sm text-muted">{t('m.pos.closedBody', { amount: s.amount, asset: s.asset })}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Button onClick={onRetry}>{t('m.pos.tryAgain')}</Button>
          <Button variant="outline" onClick={onNewSale}>
            {t('m.pos.newSale')}
          </Button>
        </div>
      </div>
    );
  }

  const paying = s.status === 'processing' || s.status === 'requires_action';
  return (
    <div className="mx-auto grid max-w-3xl gap-6 md:grid-cols-[auto_1fr]">
      <div ref={fullRef} className="flex flex-col items-center gap-3 rounded-2xl border border-border bg-surface p-5 shadow-e1 [&:fullscreen]:justify-center [&:fullscreen]:bg-white [&:fullscreen]:text-black">
        <p className="text-sm font-medium text-muted">{t('m.pos.scanToPay')}</p>
        <QrDisplay value={s.url} size={240} label={t('m.pos.qrLabel', { amount: s.amount, asset: s.asset })} />
        <p className="text-3xl font-bold">
          <Money value={s.amount} asset={s.asset} strong />
        </p>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void fullRef.current?.requestFullscreen?.().catch(() => undefined);
          }}
        >
          <Expand className="h-4 w-4" aria-hidden />
          {t('m.pos.fullScreen')}
        </Button>
      </div>
      <div className="space-y-4">
        <div className="rounded-2xl border border-border bg-surface p-5" aria-live="polite">
          <div className="flex items-center gap-3">
            <Loader2 className="h-5 w-5 animate-spin text-primary motion-reduce:animate-none" aria-hidden />
            <p className="font-semibold">{paying ? t('m.pos.customerPaying') : t('m.pos.waiting')}</p>
          </div>
          <p className="mt-2 text-sm text-muted">
            {t('m.pos.closesIn')}{' '}
            <bdi dir="ltr" className="font-mono tabular-nums">
              {clock}
            </bdi>
          </p>
          {s.lastError && (
            <p className="mt-3 flex items-start gap-2 text-sm text-danger">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>
                {t('m.pos.lastTry')} <bdi>{s.lastError.message}</bdi>
              </span>
            </p>
          )}
        </div>
        {q.error ? <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} /> : null}
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
        {mode === 'test' ? (
          <Panel title={t('m.pos.simTitle')} description={t('m.pos.simBody')}>
            <div className="grid gap-2">
              <Button variant="outline" onClick={() => void simulate('card')} loading={busy === 'card'} disabled={busy !== null || paying}>
                <CreditCard className="h-4 w-4" aria-hidden />
                {t('m.pos.simTap')}
              </Button>
              <Button variant="outline" onClick={() => void simulate('card-decline')} loading={busy === 'card-decline'} disabled={busy !== null || paying}>
                <XCircle className="h-4 w-4" aria-hidden />
                {t('m.pos.simDecline')}
              </Button>
              <Button variant="outline" onClick={() => void simulate('wallet')} loading={busy === 'wallet'} disabled={busy !== null || paying}>
                <Wallet className="h-4 w-4" aria-hidden />
                {t('m.pos.simWallet')}
              </Button>
            </div>
          </Panel>
        ) : (
          <p className="flex items-start gap-2 text-xs text-muted">
            <Smartphone className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            {t('m.pos.liveHint')}
          </p>
        )}
        <Button variant="ghost" className="w-full text-danger" onClick={() => void callOff()} loading={busy === 'cancel'} disabled={busy !== null || paying}>
          {t('m.pos.callOff')}
        </Button>
      </div>
    </div>
  );
}

function CounterQr() {
  const t = useT();
  const { can } = useM();
  const q = useMQ(['links', 'static'], (m, md) => merchantApi.links(m, md, { limit: 100 }));
  const codes = useMemo<PaymentLink[]>(() => (q.data?.data ?? []).filter((l) => l.kind === 'static_qr' && l.active), [q.data]);
  const [chosen, setChosen] = useState('');
  const code = codes.find((c) => c.id === chosen) ?? codes[0];
  const fullRef = useRef<HTMLDivElement>(null);

  if (q.error) return <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />;
  if (q.isLoading) return <RowSkeleton rows={3} />;
  if (!code) {
    return (
      <EmptyState
        icon={QrCode}
        title={t('m.pos.noStatic')}
        body={t('m.pos.noStaticBody')}
        action={can('checkout:manage') ? <LinkButton href="/m/checkout/links">{t('m.links.new')}</LinkButton> : undefined}
      />
    );
  }

  const title = code.title ?? t('m.links.untitled');
  return (
    <div className="mx-auto max-w-md space-y-4">
      {codes.length > 1 && <SelectField label={t('m.pos.whichCode')} value={code.id} onChange={(e) => setChosen(e.target.value)} options={codes.map((c) => ({ value: c.id, label: c.title ?? t('m.links.untitled') }))} />}
      <div ref={fullRef} className={cn('flex flex-col items-center gap-3 rounded-2xl border border-border bg-surface p-6 text-center shadow-e1', '[&:fullscreen]:justify-center [&:fullscreen]:bg-white [&:fullscreen]:text-black')}>
        <h2 className="font-display text-xl font-bold">
          <bdi>{title}</bdi>
        </h2>
        <QrDisplay value={code.url} size={260} label={t('m.links.qrLabel', { title })} />
        <p className="text-sm text-muted">{code.minAmount || code.maxAmount ? t('m.buttons.range', { min: code.minAmount ?? '—', max: code.maxAmount ?? '—', asset: code.asset }) : t('m.pos.staticAny', { asset: code.asset })}</p>
        <Button size="sm" variant="ghost" onClick={() => void fullRef.current?.requestFullscreen?.().catch(() => undefined)}>
          <Expand className="h-4 w-4" aria-hidden />
          {t('m.pos.fullScreen')}
        </Button>
      </div>
      <p className="text-xs text-muted">{t('m.links.staticHint')}</p>
    </div>
  );
}
