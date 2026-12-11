'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Gavel, Send, ShieldAlert, Store, UserRound, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DateText, Money, Notice, TextArea, useErrorText } from '@/components/merchant/ui';
import { ReasonLabel } from '@/components/merchant/disputes';
import { DisputeThread } from '@/components/disputes/dispute-thread';
import { adminDisputes, type PlatformDisputeDetail } from '@/lib/admin-disputes';
import { ApiError } from '@/lib/api';
import { saveDocument, type DisputeThreadItem } from '@/lib/merchant-api';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';

type Blocked = 'party' | 'reviewer' | 'missing';

/**
 * `/admin/disputes/[id]` — one dispute, as the reviewer decides it (admin #27).
 *
 * Everything the decision rests on, on one page: the payment, the claim in the
 * customer's words, the dates, the money held and where it came from, and the
 * whole thread — both sides' messages and files (`DisputeThread`, the component
 * the business's and the customer's pages draw theirs with). The reviewer can
 * add a note both sides see, and decide.
 *
 * **The decision says what it will do to the money before it is made**, in the
 * terms that matter to each side: for the business, the held amount returns to
 * where it was taken from (and a chargeback is reversed through the network);
 * for the customer, they are repaid and the business pays the 15.00 fee, with
 * any shortfall becoming a debt. Both are final and both sides are told — the
 * confirmation is the last place to stop.
 *
 * A reviewer who is a party to the dispute — its customer, or on the business's
 * team — is turned away by the service (`party_to_dispute`), and the page says
 * that in words rather than showing an error.
 */
export default function AdminDisputePage() {
  const t = useT();
  const f = useFmt();
  const errorText = useErrorText();
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<PlatformDisputeDetail | null>(null);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState<'note' | null>(null);
  const [confirm, setConfirm] = useState<'won' | 'lost' | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setD(await adminDisputes.get(id));
    } catch (e) {
      const issue = e instanceof ApiError ? e.details?.[0]?.issue : undefined;
      if (issue === 'party_to_dispute') setBlocked('party');
      else if (issue === 'not_a_reviewer') setBlocked('reviewer');
      else if (e instanceof ApiError && (e.status === 404 || e.status === 400)) setBlocked('missing');
      else setError(errorText(e));
    }
  }, [id, errorText]);

  useEffect(() => {
    void load();
  }, [load]);

  // While a decision's money is still moving, look again until it is done.
  useEffect(() => {
    if (!d || d.active || d.money.state === 'done') return;
    const timer = setTimeout(() => void load(), 2_000);
    return () => clearTimeout(timer);
  }, [d, load]);

  async function sendNote() {
    if (!d || !note.trim()) return;
    setBusy('note');
    setError(null);
    try {
      setD(await adminDisputes.message(d.id, note.trim()));
      setNote('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function decide(outcome: 'won' | 'lost') {
    if (!d) return;
    setError(null);
    try {
      setD(await adminDisputes.decide(d.id, outcome, why));
      setWhy('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setConfirm(null);
    }
  }

  const back = (
    <Link href="/admin/disputes" className="mb-4 inline-flex items-center gap-1.5 rounded-md text-sm text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
      {t('adm.disp.back')}
    </Link>
  );

  if (blocked) {
    return (
      <div className="p-6">
        {back}
        <Notice tone={blocked === 'missing' ? 'info' : 'warning'}>
          {blocked === 'party' ? t('adm.disp.isParty') : blocked === 'reviewer' ? t('adm.disp.notReviewer') : t('adm.disp.notFound')}
        </Notice>
      </div>
    );
  }

  if (!d) {
    return (
      <div className="p-6">
        {back}
        {error ? (
          <Notice tone="danger">{error}</Notice>
        ) : (
          <div className="space-y-3" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-24 animate-pulse rounded-xl bg-surface-2" />
            ))}
          </div>
        )}
      </div>
    );
  }

  const name = d.merchant.name;
  const canDecide = d.actions.includes('decide');
  const canNote = d.actions.includes('respond');
  const chargeback = d.source === 'chargeback';
  const shortfall = Number(d.money.unfrozen) > 0;

  return (
    <div className="p-6">
      {back}
      <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-text">{t('adm.disp.heading', { name })}</h1>
          <p className="mt-1 text-sm text-muted">
            <ReasonLabel code={d.reasonCode} /> · {t(`adm.disp.source.${d.source}` as MessageKey)}
          </p>
        </div>
        <div className="text-end">
          <p className="text-2xl font-semibold">
            <Money value={d.amount} asset={d.asset} strong />
          </p>
          <StateChip state={d.state} />
        </div>
      </header>

      {error && (
        <Notice tone="danger" className="mb-4">
          {error}
        </Notice>
      )}

      {!d.active && <Outcome d={d} />}

      <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
        <div className="min-w-0 space-y-6">
          <Section title={t('adm.disp.claim')}>
            <Facts
              rows={[
                [t('adm.disp.reason'), <ReasonLabel key="r" code={d.reasonCode} />],
                [t('adm.disp.inTheirWords'), <bdi key="w" className="whitespace-pre-line">{d.reason}</bdi>],
              ]}
            />
          </Section>

          <Section title={t('adm.disp.thread')}>
            <DisputeThread<DisputeThreadItem>
              items={d.thread}
              viewer="platform"
              label={t('adm.disp.thread')}
              testId="dispute-thread"
              partyLabel={(party) => (party === 'merchant' ? name : t(`adm.disp.party.${party}` as MessageKey))}
              stateLine={(it) => t(`adm.disp.stateLine.${it.state!.to}` as MessageKey)}
              time={(iso) => f.dateTime(iso)}
              download={async (item) => saveDocument(await adminDisputes.file(d.id, item.id), item.file?.name ?? 'evidence')}
              downloadLabel={(file) => t('adm.disp.downloadFile', { file })}
              sizeLabel={(size) => t('adm.disp.fileKb', { size })}
              errorText={errorText}
            />
            {canNote && (
              <div className="mt-4 space-y-2">
                <TextArea
                  label={t('adm.disp.note')}
                  hint={t('adm.disp.noteHint')}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  rows={3}
                  maxLength={1000}
                  data-testid="reviewer-note"
                />
                <div className="flex justify-end">
                  <Button size="sm" variant="outline" onClick={() => void sendNote()} loading={busy === 'note'} disabled={!note.trim()} data-testid="send-note">
                    <Send className="h-4 w-4 rtl:-scale-x-100" aria-hidden />
                    {t('adm.disp.send')}
                  </Button>
                </div>
              </div>
            )}
          </Section>
        </div>

        <aside className="space-y-6">
          <Section title={t('adm.disp.payment')}>
            <Facts
              rows={[
                [t('adm.disp.paidWith'), d.payment.card ? t('adm.disp.card', { last4: d.payment.card.last4 }) : t('adm.disp.wallet')],
                [t('adm.disp.paidAt'), <DateText key="p" iso={d.payment.paidAt} time />],
                ...(d.payment.description ? ([[t('adm.disp.bought'), <bdi key="b">{d.payment.description}</bdi>]] as Array<[string, React.ReactNode]>) : []),
                ...(d.payment.orderReference ? ([[t('adm.disp.orderRef'), <bdi key="o" dir="ltr">{d.payment.orderReference}</bdi>]] as Array<[string, React.ReactNode]>) : []),
              ]}
            />
          </Section>

          <Section title={t('adm.disp.dates')}>
            <Facts
              rows={[
                [t('adm.disp.opened'), <DateText key="o" iso={d.createdAt} time />],
                [t('adm.disp.due'), <DateText key="d" iso={d.evidenceDueAt} time />],
                [t('adm.disp.submitted'), d.submittedAt ? <DateText key="s" iso={d.submittedAt} time /> : t('adm.disp.notSubmitted')],
              ]}
            />
          </Section>

          <Section title={t('adm.disp.money')}>
            <div data-testid="dispute-money">
              <Facts
                rows={[
                  [t('adm.disp.frozen'), <Money key="f" value={d.money.frozen} asset={d.asset} strong />],
                  [t('adm.disp.feeBack'), <Money key="b" value={d.money.feeBack} asset={d.asset} />],
                  ...(shortfall ? ([[t('adm.disp.unfrozen'), <Money key="u" value={d.money.unfrozen} asset={d.asset} />]] as Array<[string, React.ReactNode]>) : []),
                ]}
              />
              <p className="mt-2 text-xs text-muted">
                {t('adm.disp.frozenFrom', { reserve: d.money.frozenFrom.reserve, pending: d.money.frozenFrom.pending, settled: d.money.frozenFrom.settled })}
              </p>
              {shortfall && <p className="mt-1 text-xs text-warning">{t('adm.disp.unfrozenHint')}</p>}
            </div>
          </Section>

          {canDecide && (
            <section className="rounded-xl border border-primary/30 bg-primary/5 p-4" aria-labelledby="decision-title">
              <h2 id="decision-title" className="flex items-center gap-2 text-sm font-semibold">
                <Gavel className="h-4 w-4 text-primary" aria-hidden />
                {t('adm.disp.decision')}
              </h2>
              <p className="mt-1 text-xs text-muted">{t('adm.disp.decisionBody')}</p>
              <div className="mt-3">
                <TextArea label={t('adm.disp.why')} value={why} onChange={(e) => setWhy(e.target.value)} rows={3} maxLength={1000} data-testid="decision-note" />
              </div>
              <div className="mt-3 grid gap-2">
                <Button onClick={() => setConfirm('won')} data-testid="decide-business">
                  <Store className="h-4 w-4" aria-hidden />
                  {t('adm.disp.forBusiness')}
                </Button>
                <Button variant="outline" onClick={() => setConfirm('lost')} data-testid="decide-customer">
                  <UserRound className="h-4 w-4" aria-hidden />
                  {t('adm.disp.forCustomer')}
                </Button>
              </div>
            </section>
          )}
        </aside>
      </div>

      <ConfirmDialog
        open={confirm === 'won'}
        title={t('adm.disp.confirmBusiness', { name })}
        description={chargeback ? t('adm.disp.confirmBusinessChargeback', { frozen: `${d.money.frozen} ${d.asset}` }) : t('adm.disp.confirmBusinessBody', { frozen: `${d.money.frozen} ${d.asset}` })}
        confirmLabel={t('adm.disp.confirm')}
        cancelLabel={t('adm.disp.cancel')}
        onConfirm={() => decide('won')}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'lost'}
        title={t('adm.disp.confirmCustomer')}
        description={
          <>
            {t('adm.disp.confirmCustomerBody', { amount: `${d.amount} ${d.asset}` })}
            {shortfall && <> {t('adm.disp.confirmShortfall', { unfrozen: `${d.money.unfrozen} ${d.asset}` })}</>}
          </>
        }
        confirmLabel={t('adm.disp.confirm')}
        cancelLabel={t('adm.disp.cancel')}
        tone="danger"
        onConfirm={() => decide('lost')}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-border bg-surface p-4">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">{title}</h2>
      {children}
    </section>
  );
}

function Facts({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="space-y-2 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-start justify-between gap-4">
          <dt className="text-muted">{label}</dt>
          <dd className="min-w-0 text-end font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function StateChip({ state }: { state: PlatformDisputeDetail['state'] }) {
  const t = useT();
  const tone =
    state === 'review'
      ? 'bg-warning/15 text-warning'
      : state === 'won' || state === 'lost'
        ? 'bg-success/12 text-success'
        : state === 'withdrawn'
          ? 'bg-surface-2 text-muted'
          : 'bg-info/12 text-info';
  return (
    <span className={cn('mt-1 inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium', tone)} data-testid="dispute-state">
      {t(`adm.disp.tab.${state}` as MessageKey)}
    </span>
  );
}

function Outcome({ d }: { d: PlatformDisputeDetail }) {
  const t = useT();
  const f = useFmt();
  const title = d.state === 'won' ? t('adm.disp.decidedBusiness') : d.state === 'lost' ? t('adm.disp.decidedCustomer') : t('adm.disp.withdrawn');
  const Icon = d.state === 'withdrawn' ? Undo2 : d.state === 'won' ? CheckCircle2 : ShieldAlert;
  const by = d.decidedBy ? t(`adm.disp.by.${d.decidedBy}` as MessageKey, { date: f.dateTime(d.resolvedAt) }) : null;
  return (
    <section role="status" className="mb-6 flex items-start gap-3 rounded-xl border border-border bg-surface p-4" data-testid="dispute-outcome">
      <Icon className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
      <div className="min-w-0">
        <p className="font-semibold">{title}</p>
        {by && <p className="text-sm text-muted">{by}</p>}
        {d.decisionNote && (
          <p className="mt-1 text-sm">
            <bdi>{d.decisionNote}</bdi>
          </p>
        )}
        <p className="mt-1 text-xs text-muted">{d.money.state === 'done' ? t('adm.disp.moneyDone') : t('adm.disp.moneyMoving')}</p>
      </div>
    </section>
  );
}
