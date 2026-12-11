'use client';

import { Download, FileCheck2 } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import type { StatementView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { DateText, Mono, SelectField } from '@/components/growth/ui';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';

/*
 * The statements page's named components (web #63: "StatementPicker,
 * DownloadList"), lifted from the page in the Phase 7 audit.
 */

/** Web #63 "StatementPicker": which wallet, and which month (the current one to date) or tax year. */
export function StatementPicker({
  mode,
  assets,
  asset,
  onAsset,
  months,
  month,
  onMonth,
  taxYears,
  year,
  onYear,
}: {
  mode: 'monthly' | 'tax' | 'pof';
  assets: string[];
  asset: string;
  onAsset: (v: string) => void;
  months: string[];
  month: string;
  onMonth: (v: string) => void;
  taxYears: Array<{ year: number; label: string }>;
  year: string;
  onYear: (v: string) => void;
}) {
  const t = useT();
  const { locale } = useDirection();
  const monthLabel = (m: string) =>
    new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-PK', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      new Date(`${m}-15T00:00:00Z`),
    );
  return (
    <>
      <SelectField
        label={t('g.st.wallet')}
        value={asset}
        onChange={(e) => onAsset(e.target.value)}
        options={(assets.length ? assets : ['PKR']).map((a) => ({ value: a, label: a }))}
      />
      {mode === 'monthly' && (
        <SelectField
          label={t('g.st.month')}
          value={month}
          onChange={(e) => onMonth(e.target.value)}
          options={months.map((m, i) => ({ value: m, label: i === 0 ? `${monthLabel(m)} · ${t('g.st.toDate')}` : monthLabel(m) }))}
        />
      )}
      {mode === 'tax' && (
        <SelectField
          label={t('g.st.year')}
          value={year}
          onChange={(e) => onYear(e.target.value)}
          options={taxYears.map((y) => ({ value: String(y.year), label: y.label }))}
        />
      )}
    </>
  );
}

/** Web #63 "DownloadList": every statement and letter made so far, newest first, each to download again. */
export function DownloadList({
  statements,
  loading,
  busyId,
  onDownload,
}: {
  statements: StatementView[] | undefined;
  loading: boolean;
  busyId: string | null;
  onDownload: (s: StatementView) => void;
}) {
  const t = useT();
  if (loading && !statements) return <RowSkeleton rows={3} />;
  if (statements && statements.length === 0) return <EmptyState icon={FileCheck2} title={t('g.st.none')} body={t('g.st.noneHint')} />;
  return (
    <ul className="divide-y divide-border">
      {(statements ?? []).map((s) => (
        <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold">
              {t(`g.st.kind.${s.kind}` as MessageKey)} · <bdi dir="ltr">{s.asset}</bdi> · <bdi>{s.period}</bdi>
            </p>
            <p className="text-xs text-muted">
              <DateText iso={s.createdAt} time /> {s.verificationCode && <Mono>{s.verificationCode}</Mono>}
            </p>
          </div>
          <Button size="sm" variant="outline" loading={busyId === `dl-${s.id}`} onClick={() => onDownload(s)}>
            <Download className="h-4 w-4" aria-hidden /> {t('g.st.download')}
          </Button>
        </li>
      ))}
    </ul>
  );
}
