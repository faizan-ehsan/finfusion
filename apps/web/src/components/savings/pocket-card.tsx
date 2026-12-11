'use client';

import Link from 'next/link';
import { cn } from '@/lib/cn';
import { GoalRing } from './goal-ring';
import type { Pocket } from '@/lib/payments-ii';
import { useDirection } from '@/lib/direction';
import { useT, type MessageKey } from '@/lib/i18n';

/**
 * PocketCard — one savings pocket in a list (screen 54).
 *
 * ## Two things wear the same card
 *
 * A **goal** pocket has a target and a progress number the service already
 * computed. A **term deposit** has neither — it has a principal, a rate, and a
 * maturity date. Rendering the term deposit's ring as "0% of no goal" would be
 * a lie of omission, so its ring shows *time elapsed toward maturity*, which is
 * the thing actually progressing.
 *
 * ## Locked is a state, not a warning
 *
 * A term deposit that has not matured cannot be withdrawn from without
 * forfeiting accrued profit. That is the deal the user chose, so it is rendered
 * as a neutral fact with the maturity date — not in danger colours. Colouring an
 * expected state red teaches people to ignore red, which matters later when
 * something is actually wrong.
 *
 * ## Accrued profit is shown even when it is zero
 *
 * A term deposit on day one has earned nothing. Hiding the row until it earns
 * something makes the product look like it forgot; showing `0.00` with the rate
 * beside it says "this is working, come back tomorrow".
 */
export interface PocketCardProps {
  pocket: Pocket;
  href?: string;
  className?: string;
  /** Index in a list; staggers the entrance so a grid doesn't pop at once. */
  index?: number;
}

/** Message keys, not words: the card is read in both languages. */
const KIND_LABEL: Record<Pocket['kind'], MessageKey> = {
  goal: 'p.pk.goal',
  term: 'p.pk.term',
};

/** Amounts keep Western digits in both languages, as statements print them. */
const fmt = (n: string | number) =>
  Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * How far a term deposit has run, 0–100.
 *
 * Derived from the maturity date and the term length rather than asked of the
 * server, because the server has no reason to compute a number that only exists
 * to fill a ring. Clamped at both ends: a clock-skewed browser should not render
 * a negative arc, and a matured-but-not-yet-swept deposit should read 100.
 */
function termElapsedPercent(term: NonNullable<Pocket['term']>): number {
  const matures = new Date(term.maturesAt).getTime();
  const started = matures - term.termDays * 86_400_000;
  const span = matures - started;
  if (span <= 0) return 100;
  return Math.min(100, Math.max(0, ((Date.now() - started) / span) * 100));
}

export function PocketCard({ pocket, href, className, index = 0 }: PocketCardProps) {
  const t = useT();
  const { locale } = useDirection();
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  const isTerm = pocket.kind === 'term';
  const locked = isTerm && pocket.status === 'open';
  const elapsed = pocket.term ? termElapsedPercent(pocket.term) : null;

  const ring = isTerm ? (
    <GoalRing
      saved={Number(pocket.balance)}
      goal={null}
      asset={pocket.asset}
      size={72}
      percent={elapsed}
      centreLabel={elapsed !== null ? `${Math.round(elapsed)}%` : undefined}
      summary={
        pocket.term
          ? t('p.pk.termSummary', {
              percent: Math.round(elapsed ?? 0),
              days: pocket.term.termDays,
              date: day(pocket.term.maturesAt),
            })
          : undefined
      }
    />
  ) : (
    <GoalRing
      saved={Number(pocket.balance)}
      goal={pocket.goal === null ? null : Number(pocket.goal)}
      asset={pocket.asset}
      size={72}
      percent={pocket.progress}
    />
  );

  const body = (
    <>
      <div className="flex items-start gap-4">
        {ring}

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate font-semibold text-text">{pocket.name}</h3>
              <p className="text-xs text-muted">{t(KIND_LABEL[pocket.kind])}</p>
            </div>
            {pocket.status === 'matured' && (
              <span className="shrink-0 rounded-full bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success">
                {t('p.pk.matured')}
              </span>
            )}
            {pocket.status === 'closed' && (
              <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">
                {t('p.pk.closed')}
              </span>
            )}
          </div>

          <p className="mt-2 text-xl font-bold tabular-nums text-text">
            {fmt(pocket.balance)}{' '}
            <span className="text-sm font-medium text-muted">{pocket.asset}</span>
          </p>

          {pocket.goal !== null && (
            <p className="text-xs text-muted">
              {t('p.pk.of', { goal: fmt(pocket.goal), asset: pocket.asset })}
              {Number(pocket.balance) >= Number(pocket.goal) && (
                <span className="ms-1 font-medium text-success">{t('p.pk.reached')}</span>
              )}
              {pocket.targetDate !== null && <span> {t('p.pk.by', { date: day(pocket.targetDate) })}</span>}
            </p>
          )}
        </div>
      </div>

      {pocket.term && (
        <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-2 border-t border-border pt-3 text-xs">
          <div>
            <dt className="text-muted">{t('p.pk.profit')}</dt>
            <dd className="font-semibold tabular-nums text-success">
              +{fmt(pocket.term.accrued)} {pocket.asset}
              <span className="ms-1 font-normal text-muted">
                {t('p.pk.profitOf', {
                  projected: fmt(pocket.term.projected),
                  rate: (pocket.term.rateBps / 100).toFixed(2),
                })}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-muted">{locked ? t('p.pk.lockedUntil') : t('p.pk.matured')}</dt>
            <dd className="font-medium text-text">{day(pocket.term.maturesAt)}</dd>
          </div>
        </dl>
      )}
    </>
  );

  const shell = cn(
    'block rounded-xl border border-border bg-surface p-4 text-start shadow-e1 animate-fade-up',
    'transition-[transform,box-shadow] duration-200',
    href &&
      'hover:-translate-y-0.5 hover:shadow-e2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
    pocket.status === 'closed' && 'opacity-60',
    className,
  );

  // The stagger is capped: past ~8 cards a growing delay stops reading as
  // choreography and starts reading as the page being slow.
  const style = { animationDelay: `${Math.min(index, 8) * 45}ms` };

  return href ? (
    <Link href={href} className={shell} style={style}>
      {body}
    </Link>
  ) : (
    <div className={shell} style={style}>
      {body}
    </div>
  );
}
