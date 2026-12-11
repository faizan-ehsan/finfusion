'use client';

import { useCallback } from 'react';
import { useT, type MessageKey } from '@/lib/i18n';
import type { InvoiceTimelineEntry, PlanInterval } from '@/lib/merchant-api';
import { DateText, Money } from '@/components/merchant/ui';

/**
 * Pieces the subscription screens (#19–#22) share: how a billing period is
 * said ("every 3 months"), a price with its period, and the timeline.
 */

/** "every month", "every 3 months" — said in the reader's language. */
export function useCadence() {
  const t = useT();
  return useCallback(
    (interval: PlanInterval, count: number) => (count === 1 ? t(`m.plans.every.${interval}` as MessageKey) : t(`m.plans.everyN.${interval}` as MessageKey, { count })),
    [t],
  );
}

export function PlanPrice({ amount, asset, interval, count }: { amount: string; asset: string; interval: PlanInterval; count: number }) {
  const cadence = useCadence();
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1">
      <Money value={amount} asset={asset} strong />
      <span className="text-sm text-muted">{cadence(interval, count)}</span>
    </span>
  );
}

const SUB_EVENTS = new Set([
  'created',
  'trial_started',
  'trial_ending_notice',
  'charged',
  'recovered',
  'payment_failed',
  'first_payment_failed',
  'plan_change_failed',
  'plan_changed',
  'change_scheduled',
  'change_requested',
  'change_canceled',
  'cancel_scheduled',
  'resumed',
  'canceled',
  'expired',
  'payment_method_updated',
  'payment_credited',
  'payment_after_end',
]);
const ACTORS = new Set(['user', 'customer', 'system', 'api_key']);

/** What happened to a subscription, in order. Unknown event types are shown by name rather than hidden. */
export function SubscriptionTimeline({ entries, asset }: { entries: InvoiceTimelineEntry[]; asset: string }) {
  const t = useT();
  if (entries.length === 0) return <p className="text-sm text-muted">—</p>;
  return (
    <ol className="relative space-y-4 border-s border-border ps-5">
      {entries.map((e) => {
        const d = e.detail;
        const str = (k: string): string => {
          const v = d[k];
          return typeof v === 'string' ? v : '';
        };
        const amount = str('amount');
        return (
          <li key={e.id} className="relative">
            <span className="absolute -start-[1.65rem] top-1.5 h-2.5 w-2.5 rounded-full bg-primary ring-4 ring-surface" aria-hidden />
            <p className="text-sm font-medium">
              {SUB_EVENTS.has(e.type) ? t(`m.sub.event.${e.type}` as MessageKey) : e.type.replace(/_/g, ' ')}
              {amount && (
                <>
                  {' · '}
                  <Money value={amount} asset={asset} />
                </>
              )}
            </p>
            {str('reason') && (
              <p className="text-xs text-muted">
                <bdi>{str('reason')}</bdi>
              </p>
            )}
            <p className="text-xs text-muted">
              <DateText iso={e.at} time /> · {t(`m.inv.actor.${ACTORS.has(e.actor.kind) ? e.actor.kind : 'system'}` as MessageKey)}
            </p>
          </li>
        );
      })}
    </ol>
  );
}
