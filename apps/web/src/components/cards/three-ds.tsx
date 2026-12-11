'use client';

import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { CheckCircle2, RefreshCw, ShieldCheck, ShieldOff, TriangleAlert, XCircle } from 'lucide-react';
import { OtpInput } from '@/components/ui/otp-input';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import type { OrderStatus } from '@/lib/cards';

/**
 * `ThreeDSChallenge` and `DeliveryTracker` — the last two components P05 §UI
 * names.
 */

// --- ThreeDSChallenge --------------------------------------------------------

/**
 * `denied` — the check failed or ran out. `declined` — the cardholder said
 * "that was not me" (P5.11). Two states because they call for different words:
 * one is a failed check, the other is a person stopping a purchase on purpose,
 * and telling them "the check was not passed" would read as blame.
 */
export type ThreeDsState = 'challenge' | 'verifying' | 'approved' | 'denied' | 'declined';

/**
 * The bank's "are you sure it's you" step.
 *
 * ## It shows what is being approved
 *
 * Merchant and amount are on screen, large, above the code entry. A challenge
 * that says only "enter your code" trains people to enter codes — which is
 * precisely the behaviour every real-world card scam depends on. The user should
 * be able to tell, from this screen alone, that the purchase in front of them is
 * not the one they are about to approve.
 *
 * ## The countdown is honest
 *
 * It runs against the real `expiresAt` from the server rather than a local
 * timer started on mount, so a backgrounded tab does not come back showing four
 * minutes left on a challenge that died two minutes ago.
 */
export function ThreeDSChallenge({
  merchantName,
  amount,
  asset,
  expiresAt,
  state,
  error,
  demoCode,
  notice,
  onSubmit,
  onCancel,
  onDeny,
  denying,
  onNewCode,
  newCodePending,
}: {
  merchantName: string;
  amount: string;
  asset: string;
  expiresAt: string;
  state: ThreeDsState;
  error?: string | null;
  /** Sandbox only: there is no phone to send the code to. */
  demoCode?: string;
  /** A neutral status line — "a new code was sent". */
  notice?: string | null;
  onSubmit: (code: string) => void;
  onCancel: () => void;
  /** "That was not me." Needs no code. P5.11. */
  onDeny?: () => void;
  denying?: boolean;
  /** Supersede this code with a fresh one (`POST /3ds/challenge`). P5.11. */
  onNewCode?: () => void;
  newCodePending?: boolean;
}) {
  const t = useT();
  const [code, setCode] = useState('');
  const remaining = useCountdown(expiresAt);

  if (state === 'approved') {
    return (
      <Outcome
        tone="success"
        icon={CheckCircle2}
        title={t('cards.3dsApproved')}
        body={t('cards.3dsApprovedBody', { merchant: merchantName })}
      />
    );
  }

  if (state === 'declined') {
    return (
      <Outcome
        tone="danger"
        icon={ShieldOff}
        title={t('cards.3dsDeniedByYou')}
        body={t('cards.3dsDeniedByYouBody')}
      />
    );
  }

  if (state === 'denied') {
    return (
      <Outcome
        tone="danger"
        icon={XCircle}
        title={t('cards.3dsDenied')}
        body={error ?? t('cards.3dsDeniedBody')}
      />
    );
  }

  const expired = remaining <= 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      className="mx-auto w-full max-w-md rounded-xl border border-border bg-surface p-6 shadow-e2"
    >
      <div className="flex items-center gap-2 text-primary">
        <ShieldCheck className="h-5 w-5" aria-hidden />
        <span className="text-sm font-semibold">{t('cards.3dsTitle')}</span>
      </div>

      {/* What is being approved, before how to approve it. */}
      <div className="mt-4 rounded-lg bg-surface-2 p-4 text-center">
        <p className="text-sm text-muted">{t('cards.3dsPayingTo')}</p>
        <p className="mt-0.5 font-display text-lg font-semibold text-text">{merchantName}</p>
        <p className="mt-2 font-display text-3xl font-extrabold tabular-nums text-text">
          <bdi dir="ltr">
            {amount} <span className="text-lg font-medium opacity-70">{asset}</span>
          </bdi>
        </p>
      </div>

      <p className="mt-5 text-center text-sm text-muted">{t('cards.3dsEnterCode')}</p>

      {demoCode && (
        <p className="mt-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-center text-xs text-info">
          {t('cards.3dsDemoCode', { code: demoCode })}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-2 text-center text-xs text-muted">
          {notice}
        </p>
      )}

      {/*
        `OtpInput` has no `disabled` prop, so the wrapper carries the state:
        `pointer-events-none` while verifying or expired, plus `aria-disabled`
        so assistive tech is told the same thing the mouse is. Adding a prop to
        the shared component to suit one caller would change a control four
        other screens already depend on.
      */}
      <div
        className={cn(
          'mt-4 flex justify-center transition-opacity',
          (state === 'verifying' || expired) && 'pointer-events-none opacity-60',
        )}
        aria-disabled={state === 'verifying' || expired}
      >
        <OtpInput length={6} value={code} onChange={setCode} error={Boolean(error)} />
      </div>

      {error && (
        <p role="alert" className="mt-3 flex items-center justify-center gap-1.5 text-sm text-danger">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
          {error}
        </p>
      )}

      <p className={cn('mt-3 text-center text-xs', expired ? 'text-danger' : 'text-muted')}>
        {expired ? t('cards.3dsExpired') : t('cards.3dsExpiresIn', { time: mmss(remaining) })}
      </p>

      {onNewCode && !expired && (
        <div className="mt-2 text-center">
          <Button
            variant="link"
            size="sm"
            type="button"
            loading={newCodePending}
            disabled={state === 'verifying'}
            onClick={onNewCode}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> {demoCode ? t('cards.3dsNewCode') : t('cards.3dsGetCode')}
          </Button>
        </div>
      )}

      <div className="mt-5 flex gap-2">
        {/*
          Deny sits where Cancel was, and Cancel moves to the header's back
          link. "Cancel" on a bank's challenge is ambiguous — cancel the check,
          or the purchase? — and the answer used to be "neither": the purchase
          stayed one correct code from approval until it expired.
        */}
        {onDeny ? (
          <Button
            variant="outline"
            block
            type="button"
            loading={denying}
            disabled={state === 'verifying'}
            onClick={onDeny}
            className="text-danger"
          >
            {t('cards.3dsDeny')}
          </Button>
        ) : (
          <Button variant="outline" block onClick={onCancel} type="button">
            {t('action.cancel')}
          </Button>
        )}
        <Button
          block
          type="button"
          loading={state === 'verifying'}
          disabled={code.length !== 6 || expired}
          onClick={() => onSubmit(code)}
        >
          {t('cards.3dsApprove')}
        </Button>
      </div>
    </motion.div>
  );
}

function Outcome({
  tone,
  icon: Icon,
  title,
  body,
}: {
  tone: 'success' | 'danger';
  icon: typeof CheckCircle2;
  title: string;
  body: string;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      className="mx-auto w-full max-w-md rounded-xl border border-border bg-surface p-8 text-center shadow-e2"
      role="status"
    >
      <div
        className={cn(
          'mx-auto grid h-14 w-14 place-items-center rounded-full',
          tone === 'success' ? 'bg-success/12 text-success' : 'bg-danger/12 text-danger',
        )}
      >
        <Icon className="h-7 w-7" aria-hidden />
      </div>
      <h2 className="mt-4 font-display text-lg font-semibold text-text">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-sm text-sm text-muted">{body}</p>
    </motion.div>
  );
}

/** Seconds left against a server timestamp, not a timer started on mount. */
function useCountdown(expiresAt: string): number {
  const [left, setLeft] = useState(() => secondsUntil(expiresAt));
  useEffect(() => {
    setLeft(secondsUntil(expiresAt));
    const id = setInterval(() => setLeft(secondsUntil(expiresAt)), 1000);
    return () => clearInterval(id);
  }, [expiresAt]);
  return left;
}

function secondsUntil(iso: string): number {
  const ms = new Date(iso).getTime() - Date.now();
  return Number.isNaN(ms) ? 0 : Math.max(0, Math.floor(ms / 1000));
}

function mmss(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// --- DeliveryTracker ---------------------------------------------------------

const STAGES: OrderStatus[] = ['ordered', 'printed', 'shipped', 'delivered'];

/**
 * Where the plastic is.
 *
 * Future stages are shown greyed rather than hidden, the same choice the
 * payments `Timeline` makes: a tracker that says only "printed" leaves the user
 * wondering what else happens, and the honest answer — "then it ships, then it
 * arrives" — is reassuring.
 */
export function DeliveryTracker({
  status,
  trackingRef,
  address,
}: {
  status: OrderStatus;
  trackingRef: string;
  address: string;
}) {
  const t = useT();

  if (status === 'cancelled') {
    return (
      <div role="status" className="rounded-lg border border-border bg-surface p-4 text-sm text-muted">
        {t('cards.orderCancelled')}
      </div>
    );
  }

  const reached = STAGES.indexOf(status);

  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm font-medium text-text">{t('cards.deliveryTitle')}</p>
        <code className="font-mono text-xs text-muted">{trackingRef}</code>
      </div>

      <ol className="relative mt-4 space-y-0">
        {STAGES.map((stage, i) => {
          const done = i <= reached;
          const current = i === reached;
          const last = i === STAGES.length - 1;
          return (
            <li key={stage} className="relative flex gap-4 pb-6 last:pb-0">
              {!last && (
                <span
                  aria-hidden
                  className={cn(
                    'absolute start-[11px] top-6 h-full w-0.5',
                    done ? 'bg-success/40' : 'bg-border',
                  )}
                />
              )}
              <span
                aria-hidden
                className={cn(
                  'relative z-10 mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full border-2 transition-colors',
                  done
                    ? 'border-success bg-success text-white'
                    : current
                      ? 'border-primary bg-bg text-primary'
                      : 'border-border bg-bg text-muted',
                )}
              >
                {done && <CheckCircle2 className="h-3.5 w-3.5" />}
              </span>
              <div className="min-w-0 flex-1">
                <p className={cn('text-sm font-medium', !done && 'text-muted')}>
                  {t(`cards.delivery.${stage}` as never)}
                </p>
                {current && (
                  <p className="mt-0.5 text-xs text-muted">{t(`cards.deliveryHint.${stage}` as never)}</p>
                )}
              </div>
            </li>
          );
        })}
      </ol>

      <p className="mt-2 border-t border-border pt-3 text-xs text-muted">{address}</p>
    </div>
  );
}
