'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HandCoins, Scale } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { adminGrowthApi, type LoanView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import {
  ApiErrorNotice,
  DataTable,
  DateText,
  GPage,
  GStatus,
  Kpi,
  KpiGrid,
  Modal,
  Money,
  Mono,
  Notice,
  Panel,
  Progress,
  Tabs,
  TextArea,
  useErrorText,
  type Column,
} from '@/components/growth/ui';

type Row = LoanView & { userId?: string };
const TABS = ['', 'active', 'overdue', 'defaulted', 'repaid', 'recovered'] as const;

/**
 * Admin #53 — loan oversight: what is lent and owed, the pool, the receivable
 * reconciled with the ledger, the loans by status, an early write-off of an
 * overdue loan (with a note; never one's own), and the credit-score rules —
 * read-only, because a weight is a money rule (ADR-018).
 */
export default function AdminLoansPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const [tab, setTab] = useState<(typeof TABS)[number]>('');
  const q = useQuery({
    queryKey: ['adm-loans', tab],
    queryFn: () => adminGrowthApi.loans(tab || undefined),
  });
  const cfg = useQuery({
    queryKey: ['adm-score-config'],
    queryFn: () => adminGrowthApi.scoreConfig(),
  });
  const [target, setTarget] = useState<Row | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = q.data;

  // An early write-off takes two reviewers (admin #53, "write-offs (approval)"):
  // this asks; a different reviewer approves or withdraws it below.
  const writeOff = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      await adminGrowthApi.writeOff(target.id, note.trim());
      setTarget(null);
      setNote('');
      await qc.invalidateQueries({ queryKey: ['adm-loans'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const [deciding, setDeciding] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const decide = async (l: Row, how: 'approve' | 'cancel') => {
    setDeciding(`${how}-${l.id}`);
    setRowError(null);
    try {
      await (how === 'approve' ? adminGrowthApi.approveWriteOff(l.id) : adminGrowthApi.cancelWriteOff(l.id));
      await qc.invalidateQueries({ queryKey: ['adm-loans'] });
    } catch (e) {
      setRowError({ id: l.id, text: errorText(e) });
    } finally {
      setDeciding(null);
    }
  };

  const columns: Array<Column<Row>> = [
    {
      key: 'who',
      header: t('g.adm.borrower'),
      cell: (l) => <Mono>{(l.userId ?? '').slice(0, 8)}</Mono>,
    },
    {
      key: 'principal',
      header: t('g.loan.principal'),
      align: 'end',
      cell: (l) => <Money value={l.principal} asset="PKR" />,
    },
    {
      key: 'owed',
      header: t('g.loan.outstanding'),
      align: 'end',
      cell: (l) => <Money value={l.outstanding} asset="PKR" strong />,
    },
    {
      key: 'band',
      header: t('g.adm.band'),
      hideBelow: 'sm',
      cell: (l) => (l.score !== null ? `${l.score} · ${l.band ?? ''}` : '—'),
    },
    {
      key: 'due',
      header: t('g.loan.finalDue'),
      hideBelow: 'md',
      cell: (l) => <DateText iso={l.dueAt} time />,
    },
    { key: 'status', header: t('g.tx.col.status'), cell: (l) => <GStatus status={l.status} /> },
    {
      key: 'act',
      header: t('g.actions'),
      cell: (l) => {
        if (l.status !== 'overdue') return null;
        const req = l.writeOffRequest;
        if (!req) {
          return (
            <Button size="sm" variant="outline" onClick={() => setTarget(l)}>
              {t('g.adm.writeOff')}
            </Button>
          );
        }
        return (
          <div className="space-y-1">
            <p className="text-xs text-muted">
              {t('g.adm.writeOffAsked', { by: req.requestedBy.slice(0, 8) })} <DateText iso={req.requestedAt} time />
              {' · '}
              <bdi>{req.note}</bdi>
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="destructive" loading={deciding === `approve-${l.id}`} onClick={() => void decide(l, 'approve')}>
                {t('g.adm.writeOffApprove')}
              </Button>
              <Button size="sm" variant="ghost" loading={deciding === `cancel-${l.id}`} onClick={() => void decide(l, 'cancel')}>
                {t('g.adm.writeOffCancel')}
              </Button>
            </div>
            {rowError?.id === l.id && (
              <p role="alert" className="text-xs text-danger">
                {rowError.text}
              </p>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <GPage title={t('g.adm.loans')} description={t('g.adm.loansIntro')}>
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      {p && (
        <>
          <KpiGrid>
            <Kpi
              label={t('g.adm.lent')}
              value={<Money value={p.lent} asset="PKR" />}
              icon={HandCoins}
            />
            <Kpi
              label={t('g.adm.owed')}
              value={<Money value={p.owed} asset="PKR" />}
              hint={t('g.adm.counts', { active: p.counts.active, overdue: p.counts.overdue })}
            />
            <Kpi
              label={t('g.adm.defaults')}
              value={p.counts.defaulted}
              hint={t('g.adm.writtenOff', { amount: p.writtenOff })}
              tone={p.counts.defaulted > 0 ? 'danger' : 'default'}
            />
            <Kpi
              label={t('g.adm.recovered')}
              value={<Money value={p.recoveredPrincipal} asset="PKR" />}
              hint={t('g.adm.repaidCount', { count: p.counts.repaid })}
              tone="success"
            />
          </KpiGrid>
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title={t('g.adm.pool')}>
              <Progress
                value={Number(p.pool.used)}
                max={Number(p.pool.limit)}
                label={t('g.adm.poolOf', { used: p.pool.used, limit: p.pool.limit })}
              />
              <p className="mt-2 text-sm text-muted">
                {t('g.adm.poolOf', { used: p.pool.used, limit: p.pool.limit })}
              </p>
              {p.dayLengthSeconds < 86_400 && (
                <p className="mt-2 text-xs text-muted">
                  {t('g.loan.sandboxClock', { seconds: p.dayLengthSeconds })}
                </p>
              )}
            </Panel>
            <Notice
              tone={
                p.receivable.matches === false
                  ? 'danger'
                  : p.receivable.matches
                    ? 'success'
                    : 'info'
              }
              title={t(p.receivable.matches === false ? 'g.settle.mismatch' : 'g.settle.matches')}
            >
              <span className="inline-flex items-center gap-1.5">
                <Scale className="h-4 w-4" aria-hidden />{' '}
                {t('g.adm.receivable', {
                  expected: p.receivable.expected,
                  ledger: p.receivable.ledger ?? '—',
                })}
              </span>
            </Notice>
          </div>
        </>
      )}
      <Tabs
        label={t('g.adm.loans')}
        tabs={TABS.map((s) => ({
          id: s,
          label: s ? t(`g.status.${s}` as MessageKey) : t('g.all'),
        }))}
        value={tab}
        onChange={setTab}
      />
      <DataTable
        caption={t('g.adm.loans')}
        columns={columns}
        rows={p?.data}
        rowKey={(l) => l.id}
        loading={q.isLoading}
        empty={<p className="text-sm text-muted">{t('g.adm.noLoans')}</p>}
      />
      {error && !target && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      {cfg.data && (
        <Panel
          title={t('g.adm.scoreRules', { version: cfg.data.version })}
          description={t('g.adm.scoreRulesHint', {
            base: cfg.data.base,
            min: cfg.data.clamp[0],
            max: cfg.data.clamp[1],
          })}
        >
          <div className="grid gap-4 lg:grid-cols-2">
            <ul className="space-y-1.5 text-sm">
              {cfg.data.factors.map((f) => (
                <li key={f.key} className="rounded-lg border border-border px-3 py-2">
                  <span className="font-medium">{t(`g.loan.factor.${f.key}` as MessageKey)}</span>
                  <span className="block text-xs text-muted" dir="ltr">
                    {f.rule}
                  </span>
                </li>
              ))}
            </ul>
            <table className="w-full text-sm">
              <caption className="sr-only">{t('g.adm.bands')}</caption>
              <thead>
                <tr className="text-xs uppercase tracking-wider text-muted">
                  <th scope="col" className="py-1.5 text-start">
                    {t('g.adm.band')}
                  </th>
                  <th scope="col" className="py-1.5 text-start">
                    {t('g.adm.from')}
                  </th>
                  <th scope="col" className="py-1.5 text-end">
                    {t('g.loan.limit')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {cfg.data.bands.map((b) => (
                  <tr key={b.band}>
                    <th scope="row" className="py-1.5 text-start font-semibold">
                      {b.band}
                    </th>
                    <td className="py-1.5">{b.from}</td>
                    <td className="py-1.5 text-end">
                      <Money value={b.limit} asset="PKR" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <Modal
        open={Boolean(target)}
        title={t('g.adm.writeOffTitle')}
        description={target ? t('g.adm.writeOffBody', { amount: target.outstanding }) : undefined}
        onClose={() => setTarget(null)}
        busy={busy}
        footer={
          <>
            <Button variant="ghost" onClick={() => setTarget(null)} disabled={busy}>
              {t('g.cancel')}
            </Button>
            <Button
              variant="destructive"
              loading={busy}
              disabled={note.trim().length < 3}
              onClick={() => void writeOff()}
            >
              {t('g.adm.writeOff')}
            </Button>
          </>
        }
      >
        <TextArea
          label={t('g.adm.reason')}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={3}
          maxLength={300}
        />
        {error && (
          <p role="alert" className="mt-2 text-sm text-danger">
            {error}
          </p>
        )}
      </Modal>
    </GPage>
  );
}
