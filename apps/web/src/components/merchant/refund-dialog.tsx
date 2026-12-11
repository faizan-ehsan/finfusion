'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Undo2 } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { isStepUp, useM } from '@/lib/use-merchant';
import { merchantApi, type Payment, type Refund } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { StepUpDialog } from '@/components/step-up-dialog';
import { Modal, Money, Notice, useErrorText } from './ui';

const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

/**
 * Refunding a payment, in full or in part (S25). The amount is checked here
 * against what is left to refund — the server checks it again and answers with
 * the exact remainder if they disagree.
 *
 * A live refund moves real money back, so the service asks for a step-up; the
 * dialog completes it in place and retries, rather than sending the person to
 * another page in the middle of a refund.
 *
 * Every attempt carries an `Idempotency-Key` (doc 12 §2): the same refund —
 * same amount, same reason — keeps its key across a lost response, a double
 * click or the step-up retry, so the service answers with the first refund
 * instead of making a second. A changed amount is a different refund and gets a
 * new key.
 */
export function RefundDialog({ payment, open, onClose, onDone }: { payment: Payment | null; open: boolean; onClose: () => void; onDone: (r: Refund) => void }) {
  const t = useT();
  const errorText = useErrorText();
  const client = useQueryClient();
  const { id, mode } = useM();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const attempt = useRef<{ body: string; key: string } | null>(null);

  useEffect(() => {
    if (!open || !payment) return;
    setAmount(payment.refundable);
    setReason('');
    setError(null);
    setStepUp(false);
    attempt.current = null;
  }, [open, payment]);

  if (!payment) return null;
  const malformed = amount !== '' && !AMOUNT.test(amount);
  const tooMuch = !malformed && amount !== '' && Number(amount) > Number(payment.refundable);
  const zero = amount !== '' && Number(amount) <= 0;
  const full = amount === payment.refundable;

  async function submit() {
    if (!id || !payment || malformed || tooMuch || zero || amount === '') return;
    setBusy(true);
    setError(null);
    try {
      const body = { amount: full ? undefined : amount, reason: reason.trim() || undefined };
      const fingerprint = JSON.stringify(body);
      if (attempt.current?.body !== fingerprint) attempt.current = { body: fingerprint, key: `refund-${payment.id}-${crypto.randomUUID()}` };
      const r = await merchantApi.refund(id, mode, payment.id, body, attempt.current.key);
      await client.invalidateQueries({ queryKey: ['m', id] });
      onDone(r);
    } catch (e) {
      if (isStepUp(e)) setStepUp(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy}
      title={t('m.refund.title')}
      description={
        <>
          {t('m.refund.left')} <Money value={payment.refundable} asset={payment.asset} strong />
        </>
      }
      footer={
        !stepUp && (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button variant="destructive" loading={busy} disabled={malformed || tooMuch || zero || amount === ''} onClick={() => void submit()}>
              <Undo2 className="h-4 w-4" aria-hidden />
              {full ? t('m.refund.full') : t('m.refund.partial', { amount, asset: payment.asset })}
            </Button>
          </>
        )
      }
    >
      {stepUp ? (
        <StepUpDialog
          reason={t('m.refund.stepUp', { amount, asset: payment.asset })}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void submit();
          }}
        />
      ) : (
        <>
          <Field
            label={t('m.refund.amount', { asset: payment.asset })}
            inputMode="decimal"
            dir="ltr"
            value={amount}
            onChange={(e) => setAmount(e.target.value.trim())}
            error={malformed ? t('m.refund.malformed') : tooMuch ? t('m.refund.tooMuch', { max: payment.refundable, asset: payment.asset }) : zero ? t('m.refund.zero') : null}
            hint={t('m.refund.amountHint')}
          />
          <Field label={t('m.refund.reason')} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} hint={t('m.refund.reasonHint')} />
          {mode === 'live' && <Notice tone="warning">{t('m.refund.live')}</Notice>}
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}
