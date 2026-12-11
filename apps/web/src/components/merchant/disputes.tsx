'use client';

import { Timer } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useFmt } from '@/components/merchant/ui';

/** Pieces the dispute screens (#26, #27) share. */

/** The reasons a customer can give — the service's `CUSTOMER_REASONS`. A chargeback carries its network's code instead. */
export const DISPUTE_REASONS = ['not_received', 'not_as_described', 'duplicate', 'unrecognised', 'canceled', 'other'] as const;

export function ReasonLabel({ code }: { code: string }) {
  const t = useT();
  return (DISPUTE_REASONS as readonly string[]).includes(code) ? <>{t(`m.disp.reason.${code}` as MessageKey)}</> : <bdi dir="ltr">{code}</bdi>;
}

/** Time left to answer, counted down — red once a day or less remains. */
export function DueIn({ iso }: { iso: string }) {
  const t = useT();
  const f = useFmt();
  const ms = Date.parse(iso) - Date.now();
  const hours = Math.floor(ms / 3_600_000);
  const text = ms <= 0 ? t('m.disp.overdue') : hours >= 48 ? t('m.disp.daysLeft', { count: Math.floor(hours / 24) }) : hours >= 1 ? t('m.disp.hoursLeft', { count: hours }) : t('m.disp.minutesLeft', { count: Math.max(1, Math.floor(ms / 60_000)) });
  return (
    <span className={cn('inline-flex items-center gap-1 text-sm', ms <= 86_400_000 ? 'font-semibold text-danger' : 'text-warning')} title={f.dateTime(iso)}>
      <Timer className="h-3.5 w-3.5" aria-hidden />
      {text}
    </span>
  );
}
