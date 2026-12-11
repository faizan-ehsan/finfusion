'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import { loansApi } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import {
  ApiErrorNotice,
  DateText,
  DefinitionList,
  GStatus,
  Modal,
  Money,
  Notice,
  Panel,
  Progress,
  UPage,
  useErrorText,
} from '@/components/growth/ui';
import { RowSkeleton } from '@/components/pay/shared';
import { RepaymentSchedule } from '@/components/growth/loan-widgets';

/**
 * Web #62 — one loan: what is owed and by when, the two installments, repaying
 * the next one or all of it early, the repayments made, and — if it went
 * wrong — what overdue and default mean, said plainly.
 */
export default function LoanDetailPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const { id } = useParams<{ id: string }>();
  const q = useQuery({
    queryKey: ['loan', id],
    queryFn: () => loansApi.one(id),
    refetchInterval: 20_000,
  });
  const [confirm, setConfirm] = useState<'installment' | 'full' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const l = q.data;

  const repay = async (mode: 'installment' | 'full') => {
    setBusy(true);
    setError(null);
    try {
      const after = await loansApi.repay(id, mode);
      qc.setQueryData(['loan', id], after);
      setDone(
        after.status === 'repaid' || after.status === 'recovered'
          ? t('g.loan.closedDone')
          : t('g.loan.repaidDone', { outstanding: after.outstanding }),
      );
      setConfirm(null);
      await qc.invalidateQueries({ queryKey: ['loan-eligibility'] });
      await qc.invalidateQueries({ queryKey: ['loans'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };


  const open = l && ['active', 'overdue', 'defaulted'].includes(l.status);
  const repaidPart = l ? Number(l.total) + Number(l.lateFeeDue) - Number(l.outstanding) : 0;

  return (
    <UPage title={t('g.loan.detail')} back="/loans">
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {!l && !q.error && <RowSkeleton rows={4} />}
      {l && (
        <>
          <section className="rounded-2xl border border-border bg-surface p-6 shadow-e1">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm text-muted">{t('g.loan.outstanding')}</p>
                <p className="font-display text-4xl font-bold">
                  <Money value={l.outstanding} asset="PKR" />
                </p>
              </div>
              <GStatus status={l.status} />
            </div>
            <div className="mt-4">
              <Progress
                value={repaidPart}
                max={Number(l.total) + Number(l.lateFeeDue)}
                label={t('g.loan.repaidOf', { paid: repaidPart.toFixed(2), total: l.total })}
              />
              <p className="mt-1 text-xs text-muted">
                {t('g.loan.repaidOf', { paid: repaidPart.toFixed(2), total: l.total })}
              </p>
            </div>
            {open && (
              <div className="mt-5 flex flex-wrap gap-2">
                {l.nextInstallment && Number(l.outstanding) > Number(l.nextInstallment.amount) && (
                  <Button onClick={() => setConfirm('installment')}>
                    {t('g.loan.payNext', { amount: l.nextInstallment.amount })}
                  </Button>
                )}
                <Button
                  variant={
                    l.nextInstallment && Number(l.outstanding) > Number(l.nextInstallment.amount)
                      ? 'outline'
                      : 'primary'
                  }
                  onClick={() => setConfirm('full')}
                >
                  {t('g.loan.payAll', { amount: l.outstanding })}
                </Button>
              </div>
            )}
            {done && (
              <p
                role="status"
                className="mt-3 inline-flex items-center gap-1.5 text-sm text-success"
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden /> {done}
              </p>
            )}
            {error && !confirm && (
              <p role="alert" className="mt-3 text-sm text-danger">
                {error}
              </p>
            )}
          </section>

          {l.status === 'overdue' && (
            <Notice tone="warning" title={t('g.loan.overdueTitle')}>
              <span className="inline-flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />{' '}
                {t('g.loan.overdueBody', { fee: l.lateFeeDue })} <DateText iso={l.defaultAt} time />
              </span>
            </Notice>
          )}
          {l.status === 'defaulted' && (
            <Notice tone="danger" title={t('g.loan.defaultedTitle')}>
              {t('g.loan.defaultedBody', { amount: l.writtenOff })}
            </Notice>
          )}
          {l.status === 'recovered' && (
            <Notice tone="success" title={t('g.loan.recoveredTitle')}>
              {t('g.loan.recoveredBody')}
            </Notice>
          )}

          <Panel
            title={t('g.loan.schedule')}
            description={
              l.dayLengthSeconds < 86_400
                ? t('g.loan.sandboxClock', { seconds: l.dayLengthSeconds })
                : undefined
            }
          >
            <RepaymentSchedule installments={l.installments} />
          </Panel>

          <Panel title={t('g.loan.details')}>
            <DefinitionList
              items={[
                { label: t('g.loan.principal'), value: <Money value={l.principal} asset="PKR" /> },
                { label: t('g.loan.chargeLabel'), value: <Money value={l.charge} asset="PKR" /> },
                { label: t('g.loan.repayTotal'), value: <Money value={l.total} asset="PKR" /> },
                {
                  label: t('g.loan.lateFees'),
                  value: <Money value={l.lateFeeDue} asset="PKR" />,
                  hidden: Number(l.lateFeeDue) === 0,
                },
                {
                  label: t('g.loan.scoreAt'),
                  value: l.score !== null ? `${l.score} · ${l.band ?? ''}` : '—',
                },
                { label: t('g.loan.disbursed'), value: <DateText iso={l.disbursedAt} time /> },
                { label: t('g.loan.finalDue'), value: <DateText iso={l.dueAt} time /> },
                {
                  label: t('g.loan.closed'),
                  value: <DateText iso={l.closedAt} time />,
                  hidden: !l.closedAt,
                },
              ]}
            />
          </Panel>

          <Panel title={t('g.loan.repayments')}>
            {l.repayments.length === 0 ? (
              <p className="text-sm text-muted">{t('g.loan.noRepayments')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {l.repayments.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                    <span>
                      <DateText iso={r.createdAt} time />
                      {r.afterWriteOff && (
                        <span className="ms-2 text-xs text-muted">{t('g.loan.afterWriteOff')}</span>
                      )}
                    </span>
                    <span className="flex items-center gap-2">
                      <Money value={r.amount} asset="PKR" strong />
                      <GStatus status={r.status} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>
      )}
      <Modal
        open={confirm !== null}
        title={t(confirm === 'full' ? 'g.loan.confirmAll' : 'g.loan.confirmNext')}
        description={
          l
            ? t('g.loan.confirmBody', {
                amount: confirm === 'full' ? l.outstanding : (l.nextInstallment?.amount ?? ''),
              })
            : undefined
        }
        onClose={() => setConfirm(null)}
        busy={busy}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)} disabled={busy}>
              {t('g.cancel')}
            </Button>
            <Button loading={busy} onClick={() => confirm && void repay(confirm)}>
              {t('g.loan.confirmAction')}
            </Button>
          </>
        }
      >
        {error && (
          <p role="alert" className={cn('text-sm text-danger')}>
            {error}
          </p>
        )}
      </Modal>
    </UPage>
  );
}
