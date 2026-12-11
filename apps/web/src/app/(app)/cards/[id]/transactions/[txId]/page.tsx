'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  ArrowDownLeft,
  CheckCircle2,
  CircleDashed,
  Gavel,
  HandCoins,
  ShieldCheck,
  Smartphone,
  Undo2,
  XCircle,
} from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Amount, ErrorState, RowSkeleton, StatusPill, formatRelative } from '@/components/pay/shared';
import {
  useCapture,
  useCardTransaction,
  useChargeback,
  useRefund,
  useVoid,
} from '@/lib/use-cards';
import type { CardTimelineEntry } from '@/lib/cards';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * `/cards/[id]/transactions/[txId]` — card transaction detail (P5.11).
 *
 * P05 §Outputs lists "transaction detail" among the web screens and M05 §2
 * describes it: "auth→capture status, refund". It did not exist; the card
 * screen's transaction rows were the whole of what a cardholder could see.
 *
 * ## The merchant's buttons are here on purpose
 *
 * Capture, release, refund and dispute are the merchant's actions, and M06 is
 * where a merchant gets an application. Until then the P05 acceptance walk —
 * "purchase → 3DS → capture → refund → chargeback, each visible in-app and in
 * the ledger" — could only be walked from a script. Putting the sandbox's
 * merchant side on the screen that shows the result makes each step visible as
 * it happens, in the timeline right above the buttons.
 */

const TIMELINE: Record<string, { key: MessageKey; icon: typeof CheckCircle2; tone: string }> = {
  'card.auth_requested': { key: 'cards.tl.auth_requested', icon: CircleDashed, tone: 'text-muted' },
  'card.3ds_issued': { key: 'cards.tl.3ds_issued', icon: ShieldCheck, tone: 'text-info' },
  'card.auth_approved': { key: 'cards.tl.auth_approved', icon: CheckCircle2, tone: 'text-success' },
  'card.auth_declined': { key: 'cards.tl.auth_declined', icon: XCircle, tone: 'text-danger' },
  'card.captured': { key: 'cards.tl.captured', icon: HandCoins, tone: 'text-text' },
  'card.auth_voided': { key: 'cards.tl.auth_voided', icon: Undo2, tone: 'text-muted' },
  'card.auth_expired': { key: 'cards.tl.auth_expired', icon: Undo2, tone: 'text-muted' },
  'card.refunded': { key: 'cards.tl.refunded', icon: ArrowDownLeft, tone: 'text-success' },
  'card.charged_back': { key: 'cards.tl.charged_back', icon: Gavel, tone: 'text-warning' },
};

export default function CardTransactionPage() {
  const t = useT();
  const { id, txId } = useParams<{ id: string; txId: string }>();
  const { detail, isLoading, error, refetch } = useCardTransaction(id, txId);

  if (isLoading) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <RowSkeleton rows={5} />
      </div>
    );
  }
  if (error || !detail) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-8">
        <PageHeader title={t('cards.txTitle')} back={`/cards/${id}`} />
        <ErrorState message={error ?? t('cards.txNotFound')} onRetry={() => void refetch()} />
      </div>
    );
  }

  const { transaction: tx, asset, captures, timeline, challengeId } = detail;
  const walletName = tx.wallet === 'apple_pay' ? 'Apple Pay' : tx.wallet === 'google_pay' ? 'Google Pay' : null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('cards.txTitle')} back={`/cards/${id}`} />

      {/* --- Summary ------------------------------------------------------------ */}
      <section className="rounded-xl border border-border bg-surface p-5 text-center shadow-e1">
        <p className="text-sm text-muted">{tx.merchantName}</p>
        <div className="mt-1 flex justify-center">
          <Amount value={tx.amount} asset={asset} size="lg" direction={tx.status === 'declined' ? undefined : 'out'} />
        </div>
        <StatusPill status={tx.status.replace('_', ' ')} className="mt-3" />
        {tx.declineReason && <p className="mt-2 text-sm text-danger">{tx.declineReason}</p>}
      </section>

      <dl className="mt-5 grid grid-cols-2 gap-3 text-sm">
        <Fact label={t('cards.txAuthorized')} value={`${tx.amount} ${asset}`} />
        <Fact label={t('cards.txCaptured')} value={`${tx.captured} ${asset}`} />
        <Fact label={t('cards.txRefunded')} value={`${tx.refunded} ${asset}`} />
        <Fact label={t('cards.txDisputed')} value={`${tx.disputed} ${asset}`} />
        <Fact
          label={t('cards.txChannel')}
          value={walletName ? `${channelLabel(t, tx.channel)} · ${walletName}` : channelLabel(t, tx.channel)}
          icon={walletName ? Smartphone : undefined}
        />
        <Fact label={t('cards.txCountry')} value={tx.merchantCountry} />
      </dl>

      {tx.status === 'pending_3ds' && challengeId && (
        <Link
          href={`/cards/3ds?${new URLSearchParams({
            challengeId,
            authorizationId: tx.id,
            cardId: id,
            merchant: tx.merchantName,
            amount: tx.amount,
            asset,
          }).toString()}`}
          className="mt-5 block"
        >
          <Button block>
            <ShieldCheck className="h-4 w-4" aria-hidden /> {t('cards.completeCheck')}
          </Button>
        </Link>
      )}

      {/* --- Timeline ----------------------------------------------------------- */}
      <section className="mt-8" aria-labelledby="timeline-heading">
        <h2 id="timeline-heading" className="mb-3 text-sm font-bold tracking-[0.12em] text-muted">
          {t('cards.txTimeline').toUpperCase()}
        </h2>
        <ol className="relative ms-3 border-s border-border">
          {timeline.map((step, i) => (
            <TimelineStep key={`${step.kind}-${i}`} step={step} asset={asset} />
          ))}
        </ol>
      </section>

      <MerchantActions
        cardId={id}
        authorizationId={tx.id}
        status={tx.status}
        asset={asset}
        captures={captures}
        remaining={subtractDecimal(tx.amount, tx.captured)}
      />
    </div>
  );
}

/**
 * `a - b` for two decimal strings, exactly.
 *
 * Through `BigInt` at the wider of the two scales rather than `Number`: ADR-006
 * keeps money out of floating point all the way to the edge, and "what is left
 * to capture" is money even when it is only being displayed.
 */
function subtractDecimal(a: string, b: string): string {
  const scale = Math.max(a.split('.')[1]?.length ?? 0, b.split('.')[1]?.length ?? 0);
  const toUnits = (v: string) => {
    const [whole, frac = ''] = v.split('.');
    return BigInt(whole + frac.padEnd(scale, '0'));
  };
  const diff = toUnits(a) - toUnits(b);
  const negative = diff < 0n;
  const digits = (negative ? -diff : diff).toString().padStart(scale + 1, '0');
  const out = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return negative ? `-${out}` : out;
}

function Fact({ label, value, icon: Icon }: { label: string; value: string; icon?: typeof Smartphone }) {
  return (
    <div className="rounded-lg border border-border bg-surface px-3 py-2">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 flex items-center gap-1 font-medium text-text">
        {Icon && <Icon className="h-3.5 w-3.5 text-muted" aria-hidden />}
        <bdi dir="ltr">{value}</bdi>
      </dd>
    </div>
  );
}

function TimelineStep({ step, asset }: { step: CardTimelineEntry; asset: string }) {
  const t = useT();
  const known = TIMELINE[step.kind];
  const Icon = known?.icon ?? CircleDashed;
  return (
    <li className="mb-4 ms-5">
      <span
        className={cn(
          'absolute -start-3 grid h-6 w-6 place-items-center rounded-full border border-border bg-surface',
          known?.tone ?? 'text-muted',
        )}
      >
        <Icon className="h-3.5 w-3.5" aria-hidden />
      </span>
      <p className="text-sm font-medium text-text">
        {t(known?.key ?? 'cards.tl.other')}
        {step.amount && (
          <span className="ms-2 font-mono text-xs tabular-nums text-muted">
            <bdi dir="ltr">
              {step.amount} {asset}
            </bdi>
          </span>
        )}
      </p>
      <p className="text-xs text-muted">
        {formatRelative(step.at)}
        {step.detail && step.kind !== 'card.auth_requested' ? ` · ${step.detail}` : ''}
      </p>
    </li>
  );
}

function channelLabel(t: ReturnType<typeof useT>, channel: string): string {
  switch (channel) {
    case 'online':
      return t('cards.channelOnline');
    case 'pos':
      return t('cards.channelPos');
    case 'atm':
      return t('cards.channelAtm');
    default:
      return t('cards.channelContactless');
  }
}

/**
 * The sandbox merchant. Every button goes through the same idempotent network
 * routes the acceptance walk uses, so what this shows is what the ledger did.
 */
function MerchantActions({
  cardId,
  authorizationId,
  status,
  asset,
  captures,
  remaining,
}: {
  cardId: string;
  authorizationId: string;
  status: string;
  asset: string;
  captures: Array<{ id: string; amount: string; returnable: string }>;
  remaining: string;
}) {
  const t = useT();
  const capture = useCapture(cardId);
  const release = useVoid(cardId);
  const refund = useRefund(cardId);
  const chargeback = useChargeback(cardId);
  const [done, setDone] = useState<string | null>(null);

  const open = status === 'approved' || status === 'partially_captured';
  const returnable = captures.filter((c) => Number(c.returnable) > 0);
  if (!open && returnable.length === 0) return null;

  const error = capture.error ?? release.error ?? refund.error ?? chargeback.error;
  const ok = () => setDone(t('cards.actionDone'));

  return (
    <section className="mt-8 rounded-xl border border-dashed border-border p-4" aria-labelledby="merchant-heading">
      <h2 id="merchant-heading" className="text-sm font-semibold text-text">
        {t('cards.merchantActions')}
      </h2>
      <p className="mt-0.5 text-xs text-muted">{t('cards.merchantActionsBody')}</p>

      {open && (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            size="sm"
            loading={capture.isPending}
            onClick={() => capture.mutate({ authorizationId }, { onSuccess: ok })}
          >
            <HandCoins className="h-4 w-4" aria-hidden />
            {t('cards.capture')} <bdi dir="ltr">{remaining} {asset}</bdi>
          </Button>
          <Button
            size="sm"
            variant="outline"
            loading={release.isPending}
            onClick={() => release.mutate({ authorizationId }, { onSuccess: ok })}
          >
            <Undo2 className="h-4 w-4" aria-hidden /> {t('cards.void')}
          </Button>
        </div>
      )}

      {returnable.map((c) => (
        <div key={c.id} className="mt-4 rounded-lg bg-surface-2 p-3">
          <p className="text-xs text-muted">
            {t('cards.txReturnable', { amount: `${c.returnable} ${asset}` })}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              loading={refund.isPending}
              onClick={() =>
                refund.mutate(
                  { captureId: c.id, reason: t('cards.refundReasonDefault') },
                  { onSuccess: ok },
                )
              }
            >
              <ArrowDownLeft className="h-4 w-4" aria-hidden /> {t('cards.refund')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              loading={chargeback.isPending}
              onClick={() =>
                chargeback.mutate(
                  // 13.1 — "merchandise/services not received", the reason
                  // code that matches the default wording.
                  { captureId: c.id, reasonCode: '13.1', reason: t('cards.chargebackReasonDefault') },
                  { onSuccess: ok },
                )
              }
            >
              <Gavel className="h-4 w-4" aria-hidden /> {t('cards.chargeback')}
            </Button>
          </div>
        </div>
      ))}

      {error && (
        <div className="mt-3">
          <ErrorState message={error.message} />
        </div>
      )}
      <p aria-live="polite" className="mt-2 text-sm text-success">
        {done ?? ''}
      </p>
    </section>
  );
}
