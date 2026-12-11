'use client';

import { useQuery } from '@tanstack/react-query';
import { Ticket } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { rewardsApi } from '@/lib/growth-api';
import { ApiErrorNotice, DateText, GStatus, Money, Panel, UPage } from '@/components/growth/ui';
import { EmptyState } from '@/components/pay/shared';
import { RedeemField } from '@/components/growth/widgets';

/** Web #60 — redeem a promo code: applied, or why not (wrong, expired, used up, too many tries); and the history. */
export default function PromoPage() {
  const t = useT();
  const q = useQuery({ queryKey: ['promo-history'], queryFn: () => rewardsApi.promoHistory() });

  return (
    <UPage title={t('g.promo.title')} back="/rewards" description={t('g.promo.intro')}>
      <Panel>
        <RedeemField />
      </Panel>
      <Panel title={t('g.promo.history')}>
        {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
        {q.data && q.data.data.length === 0 && (
          <EmptyState icon={Ticket} title={t('g.promo.none')} body={t('g.promo.noneHint')} />
        )}
        <ul className="divide-y divide-border">
          {(q.data?.data ?? []).map((p) => (
            <li
              key={`${p.code}-${p.redeemedAt}`}
              className="flex items-center justify-between gap-3 py-2.5"
            >
              <div className="min-w-0">
                <p className="font-mono text-sm font-semibold">
                  <bdi dir="ltr">{p.code}</bdi>
                </p>
                <p className="truncate text-xs text-muted">
                  {p.description ? <bdi>{p.description}</bdi> : null}{' '}
                  <DateText iso={p.redeemedAt} />
                </p>
              </div>
              <div className="flex items-center gap-2">
                {p.amount && <Money value={`+${p.amount}`} asset="PKR" className="text-success" />}
                <GStatus status={p.status} />
              </div>
            </li>
          ))}
        </ul>
      </Panel>
    </UPage>
  );
}
