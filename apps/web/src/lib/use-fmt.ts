'use client';

import { useMemo } from 'react';
import { useDirection } from '@/lib/direction';

/**
 * Dates and numbers in the reader's language — with Western digits in Urdu
 * too, the way every Pakistani statement prints them (see `ur.ts`).
 */
export function useFmt() {
  const { locale } = useDirection();
  const tag = locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB';
  return useMemo(() => {
    const dateF = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short', year: 'numeric' });
    const dayF = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const timeF = new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const clockF = new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit' });
    const numF = new Intl.NumberFormat(tag, { maximumFractionDigits: 1 });
    const rel = new Intl.RelativeTimeFormat(tag, { numeric: 'auto' });
    const valid = (iso: string | null | undefined) => (iso && !Number.isNaN(new Date(iso).getTime()) ? new Date(iso) : null);
    return {
      date: (iso: string | null | undefined) => (valid(iso) ? dateF.format(valid(iso)!) : '—'),
      dateTime: (iso: string | null | undefined) => (valid(iso) ? timeF.format(valid(iso)!) : '—'),
      /** The time of day alone, for a list already grouped by day. */
      time: (iso: string | null | undefined) => (valid(iso) ? clockF.format(valid(iso)!) : '—'),
      /** A `YYYY-MM-DD` UTC day, as a chart label. */
      day: (ymd: string) => dayF.format(new Date(`${ymd}T00:00:00Z`)),
      number: (n: number) => numF.format(n),
      relative: (iso: string | null | undefined) => {
        const d = valid(iso);
        if (!d) return '—';
        const secs = Math.round((d.getTime() - Date.now()) / 1000);
        const abs = Math.abs(secs);
        if (abs < 60) return rel.format(secs, 'second');
        if (abs < 3600) return rel.format(Math.round(secs / 60), 'minute');
        if (abs < 86_400) return rel.format(Math.round(secs / 3600), 'hour');
        if (abs < 7 * 86_400) return rel.format(Math.round(secs / 86_400), 'day');
        return dateF.format(d);
      },
    };
  }, [tag]);
}
