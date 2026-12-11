'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, KeyRound, RotateCcw, Search, UserCheck, XCircle } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { agentsApi, type AgentTx } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  DefinitionList,
  GStatus,
  Money,
  Notice,
  Panel,
  isAmount,
  useErrorText,
} from '@/components/growth/ui';

/**
 * CashOpForm (M07 §3) — agent #4 and #5. The customer's phone or @tag and the
 * amount; the customer receives a six-digit code and reads it out; the agent
 * types it; the money moves. Every rule is the server's (limits, KYC, the
 * fee) — this form shows its answers, the fee before the code is sent, and
 * what to do when a code is wrong, late or never arrived.
 */
export function CashOpForm({ kind }: { kind: 'cash_in' | 'cash_out' }) {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const [customer, setCustomer] = useState('');
  const [label, setLabel] = useState<{
    customerLabel: string;
    eligible: boolean;
    reason: string | null;
  } | null>(null);
  const [amount, setAmount] = useState('');
  const [op, setOp] = useState<AgentTx | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (op?.status !== 'awaiting_otp') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [op?.status]);

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
      if (op) setOp(await agentsApi.cashOne(op.id).catch(() => op));
    } finally {
      setBusy(null);
    }
  };

  const reset = () => {
    setOp(null);
    setCode('');
    setAmount('');
    setCustomer('');
    setLabel(null);
    setError(null);
    void qc.invalidateQueries({ queryKey: ['agent-dashboard'] });
  };

  const secondsLeft = op?.codeExpiresAt
    ? Math.max(0, Math.round((new Date(op.codeExpiresAt).getTime() - now) / 1000))
    : 0;

  if (op && op.status === 'posted') {
    return (
      <Panel>
        <div className="flex flex-col items-center gap-3 py-6 text-center" role="status">
          <CheckCircle2 className="h-12 w-12 text-success" aria-hidden />
          <h2 className="font-display text-xl font-bold">
            {t(kind === 'cash_in' ? 'g.cash.doneIn' : 'g.cash.doneOut')}
          </h2>
          <p className="text-sm text-muted">
            {t(kind === 'cash_in' ? 'g.cash.doneInBody' : 'g.cash.doneOutBody', {
              amount: op.amount,
            })}
          </p>
        </div>
        <DefinitionList
          items={[
            { label: t('g.cash.customer'), value: <bdi>{op.customerLabel}</bdi> },
            { label: t('g.cash.amount'), value: <Money value={op.amount} asset="PKR" /> },
            {
              label: t('g.cash.fee'),
              value: <Money value={op.fee} asset="PKR" />,
              hidden: kind === 'cash_in',
            },
            {
              label: t('g.cash.yourCommission'),
              value: <Money value={op.commission} asset="PKR" className="text-success" />,
            },
            {
              label: t('g.cash.reference'),
              value: (
                <bdi dir="ltr" className="font-mono text-xs">
                  {op.id}
                </bdi>
              ),
            },
          ]}
        />
        <div className="mt-5 flex flex-wrap gap-2 print:hidden">
          <Button onClick={() => window.print()} variant="outline">
            {t('g.cash.printReceipt')}
          </Button>
          <Button onClick={reset}>{t('g.cash.another')}</Button>
        </div>
      </Panel>
    );
  }

  if (op && op.status !== 'awaiting_otp') {
    return (
      <Panel>
        <div className="flex flex-col items-center gap-3 py-6 text-center" role="alert">
          <XCircle className="h-12 w-12 text-danger" aria-hidden />
          <h2 className="font-display text-xl font-bold">
            {t(`g.cash.ended.${op.status}` as MessageKey)}
          </h2>
          {op.failureMessage && (
            <p className="max-w-md text-sm text-muted">
              <bdi>{op.failureMessage}</bdi>
            </p>
          )}
        </div>
        <Button onClick={reset}>{t('g.cash.startAgain')}</Button>
      </Panel>
    );
  }

  if (op) {
    return (
      <Panel
        title={t('g.cash.enterCode')}
        description={t('g.cash.enterCodeHint', { name: op.customerLabel ?? '' })}
      >
        {op.codeSent === false && (
          <Notice tone="warning" title={t('g.cash.notSent')}>
            {t('g.cash.notSentBody')}
          </Notice>
        )}
        <DefinitionList
          items={[
            { label: t('g.cash.customer'), value: <bdi>{op.customerLabel}</bdi> },
            { label: t('g.cash.amount'), value: <Money value={op.amount} asset="PKR" /> },
            {
              label: t('g.cash.fee'),
              value: <Money value={op.fee} asset="PKR" />,
              hidden: kind === 'cash_in',
            },
            {
              label: t('g.cash.total'),
              value: <Money value={op.total} asset="PKR" strong />,
              hidden: kind === 'cash_in',
            },
          ]}
        />
        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run('confirm', async () => setOp(await agentsApi.confirm(op.id, code.trim())));
          }}
        >
          <Field
            label={t('g.cash.code')}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            dir="ltr"
            leftIcon={<KeyRound className="h-4 w-4" />}
            hint={t('g.cash.codeHint', { seconds: secondsLeft, tries: op.attemptsLeft ?? 0 })}
            error={error}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              loading={busy === 'confirm'}
              disabled={code.length !== 6 || secondsLeft === 0}
            >
              {t(kind === 'cash_in' ? 'g.cash.confirmIn' : 'g.cash.confirmOut')}
            </Button>
            <Button
              type="button"
              variant="outline"
              loading={busy === 'resend'}
              onClick={() => void run('resend', async () => setOp(await agentsApi.resend(op.id)))}
            >
              <RotateCcw className="h-4 w-4" aria-hidden /> {t('g.cash.resend')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              loading={busy === 'cancel'}
              onClick={() => void run('cancel', async () => setOp(await agentsApi.cancel(op.id)))}
            >
              {t('g.cash.cancel')}
            </Button>
          </div>
        </form>
        <p className="mt-3">
          <GStatus status={op.status} />
        </p>
      </Panel>
    );
  }

  return (
    <Panel
      title={t(kind === 'cash_in' ? 'g.cash.titleIn' : 'g.cash.titleOut')}
      description={t(kind === 'cash_in' ? 'g.cash.introIn' : 'g.cash.introOut')}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void run('start', async () =>
            setOp(
              await agentsApi.startCash(kind === 'cash_in' ? 'cashin' : 'cashout', {
                customer: customer.trim(),
                amount: amount.trim(),
              }),
            ),
          );
        }}
      >
        <div className="flex items-end gap-2">
          <div className="flex-1">
            <Field
              label={t('g.cash.customer')}
              hint={t('g.cash.customerHint')}
              value={customer}
              onChange={(e) => {
                setCustomer(e.target.value);
                setLabel(null);
              }}
              dir="ltr"
              required
            />
          </div>
          <Button
            type="button"
            variant="outline"
            loading={busy === 'lookup'}
            disabled={customer.trim().length < 2}
            onClick={() =>
              void run('lookup', async () => setLabel(await agentsApi.lookup(customer.trim())))
            }
          >
            <Search className="h-4 w-4" aria-hidden /> {t('g.cash.find')}
          </Button>
        </div>
        {label && (
          <Notice tone={label.eligible ? 'success' : 'warning'} title={label.customerLabel}>
            <span className="inline-flex items-center gap-1.5">
              <UserCheck className="h-4 w-4" aria-hidden />{' '}
              {label.eligible
                ? t('g.cash.canServe')
                : t(`g.cash.reason.${label.reason ?? 'customer_kyc_required'}` as MessageKey)}
            </span>
          </Notice>
        )}
        <Field
          label={t('g.cash.amount')}
          hint={t('g.cash.amountHint')}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          inputMode="decimal"
          dir="ltr"
          required
        />
        {kind === 'cash_out' && isAmount(amount) && (
          <p className="text-sm text-muted">{t('g.cash.feeNote', { fee: feeFor(amount) })}</p>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <Button
          type="submit"
          loading={busy === 'start'}
          disabled={!isAmount(amount) || customer.trim().length < 2}
        >
          {t('g.cash.sendCode')}
        </Button>
      </form>
    </Panel>
  );
}

/** The fee the server will charge (1.5%, at least Rs 15) — shown before the code goes out; the server's figure is the one that counts. */
function feeFor(amount: string): string {
  const paisa = Math.round(Number(amount) * 100);
  const fee = Math.max(Math.round((paisa * 150) / 10_000), 1500);
  return (fee / 100).toFixed(2);
}
