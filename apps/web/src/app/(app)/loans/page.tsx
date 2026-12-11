'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Gauge, HandCoins, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import { useDirection } from '@/lib/direction';
import { loansApi } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  DateText,
  GStatus,
  Money,
  Notice,
  Panel,
  Progress,
  UPage,
  useErrorText,
} from '@/components/growth/ui';
import { RowSkeleton } from '@/components/pay/shared';
import { LoanOffer } from '@/components/growth/loan-widgets';

const toMinor = (v: string) => Math.round(Number(v) * 100);

/**
 * Web #61 — the nano-loan: the credit score with every factor that made it,
 * the offer (Rs 1,000 – 25,000 by band, 30 days, two installments, 5% flat),
 * the terms in plain words, and the loans already taken. One loan at a time.
 */
export default function LoansPage() {
  const t = useT();
  const errorText = useErrorText();
  const router = useRouter();
  const { locale } = useDirection();
  const elig = useQuery({ queryKey: ['loan-eligibility'], queryFn: () => loansApi.eligibility() });
  const list = useQuery({ queryKey: ['loans'], queryFn: () => loansApi.list() });
  const [amount, setAmount] = useState('');
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const e = elig.data;

  const valid = useMemo(() => {
    if (!e || !/^\d{1,7}(\.\d{1,2})?$/.test(amount.trim())) return false;
    const n = toMinor(amount);
    return n >= toMinor(e.offer.min) && n <= toMinor(e.limit);
  }, [amount, e]);

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const loan = await loansApi.apply(amount.trim());
      router.push(`/loans/${loan.id}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <UPage title={t('g.loan.title')} description={t('g.loan.intro')}>
      {elig.error && <ApiErrorNotice error={elig.error} onRetry={() => void elig.refetch()} />}
      {!e && !elig.error && <RowSkeleton rows={4} />}
      {e && (
        <>
          {e.openLoan && (
            <Link
              href={`/loans/${e.openLoan.id}`}
              className="block rounded-2xl border border-primary/40 bg-primary/5 p-5 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm text-muted">{t('g.loan.open')}</p>
                  <p className="font-display text-2xl font-bold">
                    <Money value={e.openLoan.outstanding} asset="PKR" />
                  </p>
                  {e.openLoan.nextInstallment && (
                    <p
                      className={cn(
                        'text-sm',
                        e.openLoan.nextInstallment.overdue ? 'text-danger' : 'text-muted',
                      )}
                    >
                      {t('g.loan.nextDue', { amount: e.openLoan.nextInstallment.amount })}{' '}
                      <DateText iso={e.openLoan.nextInstallment.dueAt} time />
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <GStatus status={e.openLoan.status} />
                  <ChevronRight className="h-5 w-5 text-muted rtl:rotate-180" aria-hidden />
                </div>
              </div>
            </Link>
          )}

          <Panel title={t('g.loan.score')} description={t('g.loan.scoreHint')}>
            <div className="flex flex-wrap items-center gap-6">
              <div className="flex items-center gap-3">
                <Gauge className="h-10 w-10 text-primary" aria-hidden />
                <div>
                  <p className="font-display text-4xl font-bold tabular-nums">{e.score}</p>
                  <p className="text-sm text-muted">
                    {t('g.loan.band', {
                      band: e.band === 'ineligible' ? t('g.loan.bandNone') : e.band,
                    })}
                  </p>
                </div>
              </div>
              <div className="min-w-[12rem] flex-1">
                <Progress
                  value={e.score - 300}
                  max={550}
                  label={t('g.loan.scoreOf', { score: e.score })}
                />
                <p className="mt-1 text-xs text-muted">{t('g.loan.scoreOf', { score: e.score })}</p>
              </div>
              <div>
                <p className="text-xs text-muted">{t('g.loan.limit')}</p>
                <p className="font-display text-xl font-bold">
                  <Money value={e.limit} asset="PKR" />
                </p>
              </div>
            </div>
            <ul className="mt-4 grid gap-2 sm:grid-cols-2">
              {e.factors.map((f) => (
                <li
                  key={f.key}
                  className="flex items-start justify-between gap-3 rounded-lg border border-border px-3 py-2 text-sm"
                >
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {t(`g.loan.factor.${f.key}` as MessageKey)}
                    </span>
                    {locale === 'en' && (
                      <span className="block text-xs text-muted">{f.detail}</span>
                    )}
                  </span>
                  <span
                    className={cn(
                      'font-semibold tabular-nums',
                      f.points > 0 ? 'text-success' : f.points < 0 ? 'text-danger' : 'text-muted',
                    )}
                  >
                    <bdi dir="ltr">{f.points > 0 ? `+${f.points}` : f.points}</bdi>
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-muted">{t('g.loan.version', { version: e.version })}</p>
          </Panel>

          {!e.eligible && !e.openLoan && (
            <Notice tone="warning" title={t('g.loan.notYet')}>
              <ul className="list-disc space-y-1 ps-5">
                {(e.reasons.length ? e.reasons : ['score_too_low']).map((r) => (
                  <li key={r}>{t(`g.loan.reason.${r}` as MessageKey)}</li>
                ))}
              </ul>
              {e.reasons.includes('kyc_required') && (
                <Link href="/kyc" className="mt-2 inline-block font-semibold text-primary">
                  {t('g.onboard.kycAction')}
                </Link>
              )}
            </Notice>
          )}

          {e.eligible && (
            <Panel
              title={t('g.loan.offer')}
              description={t('g.loan.offerHint', { min: e.offer.min, max: e.limit })}
            >
              <form
                className="space-y-4"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void apply();
                }}
              >
                <Field
                  label={t('g.loan.amount')}
                  value={amount}
                  onChange={(ev) => setAmount(ev.target.value)}
                  inputMode="decimal"
                  dir="ltr"
                  leftIcon={<HandCoins className="h-4 w-4" />}
                  hint={t('g.loan.amountHint', { min: e.offer.min, max: e.limit })}
                  error={error}
                />
                <div className="flex flex-wrap gap-2">
                  {[e.offer.min, (Number(e.limit) / 2).toFixed(2), e.limit]
                    .filter((v, i, a) => a.indexOf(v) === i && Number(v) >= Number(e.offer.min))
                    .map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setAmount(String(Math.floor(Number(v))))}
                        className="rounded-full border border-border px-3 py-1 text-sm hover:border-primary hover:text-primary"
                      >
                        <bdi dir="ltr">Rs {Math.floor(Number(v)).toLocaleString('en-PK')}</bdi>
                      </button>
                    ))}
                </div>
                {valid && <LoanOffer amount={amount} offer={e.offer} />}
                <div className="rounded-xl border border-border p-4 text-sm">
                  <p className="flex items-center gap-1.5 font-semibold">
                    <ShieldCheck className="h-4 w-4 text-primary" aria-hidden /> {t('g.loan.terms')}
                  </p>
                  <ul className="mt-2 list-disc space-y-1 ps-5 text-muted">
                    <li>
                      {t('g.loan.term1', {
                        days: e.offer.termDays,
                        percent: e.offer.chargePercent,
                      })}
                    </li>
                    <li>{t('g.loan.term2', { fee: e.offer.lateFee })}</li>
                    <li>{t('g.loan.term3', { days: e.offer.defaultAfterDays })}</li>
                    <li>{t('g.loan.term4')}</li>
                  </ul>
                  <label className="mt-3 flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4"
                      checked={agree}
                      onChange={(ev) => setAgree(ev.target.checked)}
                    />
                    <span>{t('g.loan.agree')}</span>
                  </label>
                </div>
                <Button type="submit" variant="gradient" loading={busy} disabled={!valid || !agree}>
                  {t('g.loan.take', { amount: valid ? amount : '—' })}
                </Button>
              </form>
            </Panel>
          )}
        </>
      )}

      <Panel title={t('g.loan.history')}>
        {list.error && <ApiErrorNotice error={list.error} onRetry={() => void list.refetch()} />}
        {list.data && list.data.data.length === 0 && (
          <p className="text-sm text-muted">{t('g.loan.noHistory')}</p>
        )}
        <ul className="divide-y divide-border">
          {(list.data?.data ?? []).map((l) => (
            <li key={l.id}>
              <Link
                href={`/loans/${l.id}`}
                className="flex items-center justify-between gap-3 py-3 hover:text-primary"
              >
                <div>
                  <p className="text-sm font-semibold">
                    <Money value={l.principal} asset="PKR" />
                  </p>
                  <p className="text-xs text-muted">
                    <DateText iso={l.createdAt} />
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {Number(l.outstanding) > 0 && (
                    <Money value={l.outstanding} asset="PKR" className="text-sm" />
                  )}
                  <GStatus status={l.status} />
                  <ChevronRight className="h-4 w-4 text-muted rtl:rotate-180" aria-hidden />
                </div>
              </Link>
            </li>
          ))}
        </ul>
      </Panel>
    </UPage>
  );
}
