'use client';

import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { ArrowDownToLine, ArrowUpFromLine, Lock, Pencil } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ErrorState, RowSkeleton, formatDateTime } from '@/components/pay/shared';
import { GoalRing } from '@/components/savings/goal-ring';
import {
  useClosePocket,
  usePocket,
  usePocketMovement,
  usePocketMovements,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/savings/[id]` — one pocket, up close (web screen 55).
 *
 * ## A term deposit cannot be topped up or dipped into, and the screen says why
 *
 * The service rejects deposits and withdrawals on an open term deposit — the
 * principal and the maturity date are the agreement. Rather than showing
 * disabled buttons with no explanation, the panel is replaced by a statement of
 * what happens and when. A disabled control tells a user they did something
 * wrong; a sentence tells them how the product works.
 *
 * ## Breaking a term early is offered, with the cost stated first
 *
 * `close` on an open term forfeits the profit accrued so far. That is the whole
 * consequence, it is knowable before the click, and it belongs in the
 * confirmation rather than in a toast afterwards.
 */
export default function PocketDetailPage() {
  const t = useT();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params.id;

  const { pocket, isLoading, error } = usePocket(id);
  const { movements } = usePocketMovements(id);
  const move = usePocketMovement();
  const close = useClosePocket();

  const [direction, setDirection] = useState<'deposit' | 'withdraw'>('deposit');
  const [amount, setAmount] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);

  const fmt = (v: string | number) =>
    Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const isTerm = pocket?.kind === 'term';
  const locked = isTerm && pocket.status === 'open';

  const amountNumber = Number(amount);
  const amountWrong = amount !== '' && (!Number.isFinite(amountNumber) || amountNumber <= 0);
  const overBalance =
    direction === 'withdraw' && pocket !== null && amountNumber > Number(pocket.balance);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    move.mutate(
      { id, direction, amount },
      {
        onSuccess: () => setAmount(''),
        onError: (err) =>
          setFormError(err instanceof ApiError ? err.message : t('savings.moveFailed')),
      },
    );
  };

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={pocket?.name ?? t('savings.title')} back="/savings" />

      {error && <ErrorState message={error} />}
      {isLoading && <RowSkeleton rows={4} />}

      {pocket && (
        <>
          <div className="flex flex-col items-center rounded-xl border border-border bg-surface p-6 text-center shadow-e1">
            <GoalRing
              saved={Number(pocket.balance)}
              goal={pocket.goal === null ? null : Number(pocket.goal)}
              asset={pocket.asset}
              size={128}
              percent={pocket.progress}
            />
            <p className="mt-4 text-3xl font-bold tabular-nums text-text">
              {fmt(pocket.balance)}{' '}
              <span className="text-base font-medium text-muted">{pocket.asset}</span>
            </p>
            {pocket.goal !== null && (
              <p className="mt-1 text-sm text-muted">
                of {fmt(pocket.goal)} {pocket.asset}
                {pocket.targetDate && ` by ${formatDateTime(pocket.targetDate)}`}
              </p>
            )}

            {pocket.term && (
              <dl className="mt-5 grid w-full grid-cols-2 gap-3 border-t border-border pt-4 text-start text-xs">
                <div>
                  <dt className="text-muted">{t('savings.profitEarned')}</dt>
                  <dd className="font-semibold tabular-nums text-success">
                    +{fmt(pocket.term.accrued)} {pocket.asset}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted">{t('savings.profitAtMaturity')}</dt>
                  <dd className="font-semibold tabular-nums text-text">
                    {fmt(pocket.term.projected)} {pocket.asset}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted">{t('savings.rate')}</dt>
                  <dd className="font-medium text-text">
                    {(pocket.term.rateBps / 100).toFixed(2)}% a year
                  </dd>
                </div>
                <div>
                  <dt className="text-muted">{t('savings.matures')}</dt>
                  <dd className="font-medium text-text">{formatDateTime(pocket.term.maturesAt)}</dd>
                </div>
              </dl>
            )}
          </div>

          {/* --- Move money, or explain why not ---------------------------- */}
          {pocket.status === 'closed' ? (
            <p className="mt-5 rounded-lg bg-surface-2 px-3 py-2.5 text-sm text-muted">
              {t('savings.closedNotice')}
            </p>
          ) : locked ? (
            <p className="mt-5 flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2.5 text-sm text-info">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>
                A term deposit is fixed. The principal and profit are paid into your wallet on{' '}
                {pocket.term && formatDateTime(pocket.term.maturesAt)}. You can break it early, but
                the profit earned so far is forfeited.
              </span>
            </p>
          ) : (
            <form
              onSubmit={submit}
              className="mt-5 flex flex-col gap-3 rounded-xl border border-border bg-surface p-4 shadow-e1"
            >
              <div role="group" aria-label={t('savings.history')} className="flex gap-2">
                {(['deposit', 'withdraw'] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDirection(d)}
                    aria-pressed={direction === d}
                    className={cn(
                      'flex flex-1 items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition-colors',
                      'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      direction === d
                        ? 'border-primary bg-primary text-primary-fg'
                        : 'border-border bg-surface text-text hover:bg-surface-2',
                    )}
                  >
                    {d === 'deposit' ? (
                      <ArrowDownToLine className="h-4 w-4" aria-hidden />
                    ) : (
                      <ArrowUpFromLine className="h-4 w-4" aria-hidden />
                    )}
                    {d === 'deposit' ? t('savings.addMoney') : t('savings.takeOut')}
                  </button>
                ))}
              </div>

              <Field
                label={t('savings.amountLabel', { asset: pocket.asset })}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                error={
                  amountWrong
                    ? t('autopay.maxInvalid')
                    : overBalance
                      ? t('p.x.holds', { amount: fmt(pocket.balance), asset: pocket.asset })
                      : null
                }
                inputMode="decimal"
              />

              {formError && (
                <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
                  {formError}
                </p>
              )}

              <Button
                type="submit"
                block
                disabled={!amount || amountWrong || overBalance || move.isPending}
              >
                {move.isPending
                  ? t('p.x.working')
                  : direction === 'deposit'
                    ? t('p.x.add', { amount: fmt(amount || 0), asset: pocket.asset })
                    : t('p.x.takeOut', { amount: fmt(amount || 0), asset: pocket.asset })}
              </Button>
            </form>
          )}

          {pocket.status !== 'closed' && (
            <div className="mt-3 flex gap-2">
              {!isTerm && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => router.push(`/savings/new?edit=${pocket.id}`)}
                >
                  <Pencil className="h-4 w-4" aria-hidden /> {t('savings.editGoal')}
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => setConfirmClose(true)}>
                {locked ? t('savings.breakEarly') : t('savings.closePocket')}
              </Button>
            </div>
          )}

          {/* --- History --------------------------------------------------- */}
          {movements && movements.length > 0 && (
            <section className="mt-8">
              <h2 className="mb-3 text-sm font-semibold text-text">{t('savings.history')}</h2>
              {/*
                `amount` is **signed** and already in major units — the service
                signs it in the database and keeps the sign through the mapping,
                precisely so a history cannot render a withdrawal as a deposit.
                So direction is read off the sign rather than from a separate
                field that could disagree with it.
              */}
              <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
                {movements.map((m) => {
                  const value = Number(m.amount);
                  const incoming = value >= 0;
                  return (
                    <li key={m.id} className="flex items-center justify-between gap-3 px-4 py-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium capitalize text-text">
                          {m.source.replace(/_/g, ' ')}
                        </p>
                        <p className="text-xs text-muted">
                          {formatDateTime(m.at)}
                          {m.note && ` · ${m.note}`}
                        </p>
                      </div>
                      <span
                        className={cn(
                          'shrink-0 text-sm font-semibold tabular-nums',
                          incoming ? 'text-success' : 'text-text',
                        )}
                      >
                        {incoming ? '+' : '−'}
                        {fmt(Math.abs(value))} {pocket.asset}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmClose}
        title={locked ? t('savings.breakTitle') : t('savings.closeTitle')}
        description={
          locked && pocket?.term
            ? t('p.x.forfeit', {
                profit: fmt(pocket.term.accrued),
                principal: fmt(pocket.term.principal),
                asset: pocket.asset,
              })
            : t('p.x.closeBody')
        }
        confirmLabel={locked ? t('savings.breakEarly') : t('savings.closePocket')}
        tone="danger"
        onConfirm={() => {
          close.mutate(id, {
            onError: (e) =>
              setFormError(e instanceof ApiError ? e.message : t('p.x.closeFailed')),
          });
          setConfirmClose(false);
        }}
        onCancel={() => setConfirmClose(false)}
      />
    </div>
  );
}
