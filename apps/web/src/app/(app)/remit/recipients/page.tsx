'use client';

import { useState } from 'react';
import { Pencil, Plus, Trash2, Users } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState, ErrorState, Ltr, RowSkeleton } from '@/components/pay/shared';
import {
  useCorridors,
  useForgetRecipient,
  useRemitRecipients,
  useRenameRecipient,
  useSaveRecipient,
} from '@/lib/use-payments-ii';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import type { DeliveryMethod, RemitRecipient } from '@/lib/payments-ii';

/**
 * `/remit/recipients` — people you send to abroad (web screen 45).
 *
 * ## Delivery details are set once and never edited
 *
 * `PATCH /remit/recipients/:id` accepts `nickname`, `fullName` and `bankName` —
 * and deliberately **not** `detail` or `delivery`. An account number that can be
 * edited in place is an account number that can be changed after the user has
 * stopped checking it, which is precisely the shape of a real-world attack on
 * remittance. Changing where money goes means adding a new recipient, which
 * looks like a new recipient in the list.
 *
 * The form says so rather than silently disabling the field, because a user who
 * mistypes an IBAN needs to know what to do next.
 */
const DELIVERY_LABEL: Record<DeliveryMethod, MessageKey> = {
  wallet: 'remit.deliveryWallet',
  bank: 'remit.deliveryBank',
  cash_pickup: 'remit.deliveryCash',
};

export default function RecipientsPage() {
  const t = useT();
  const { recipients, isLoading, error, refetch } = useRemitRecipients();
  const { corridors } = useCorridors();

  const save = useSaveRecipient();
  const rename = useRenameRecipient();
  const forget = useForgetRecipient();

  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<RemitRecipient | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [corridorId, setCorridorId] = useState('');
  const [nickname, setNickname] = useState('');
  const [fullName, setFullName] = useState('');
  const [delivery, setDelivery] = useState<DeliveryMethod>('wallet');
  const [detail, setDetail] = useState('');
  const [bankName, setBankName] = useState('');

  const reset = () => {
    setAdding(false);
    setEditing(null);
    setCorridorId('');
    setNickname('');
    setFullName('');
    setDelivery('wallet');
    setDetail('');
    setBankName('');
    setFormError(null);
  };

  const startEdit = (r: RemitRecipient) => {
    setEditing(r);
    setAdding(false);
    setNickname(r.nickname);
    setFullName(r.fullName);
    setBankName(r.bankName ?? '');
    setFormError(null);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const onError = (err: unknown) =>
      setFormError(err instanceof ApiError ? err.message : t('remit.saveFailed'));

    if (editing) {
      rename.mutate(
        { id: editing.id, body: { nickname, fullName, bankName: bankName || undefined } },
        { onSuccess: reset, onError },
      );
    } else {
      save.mutate(
        {
          corridorId,
          nickname,
          fullName,
          delivery,
          detail,
          bankName: delivery === 'bank' ? bankName : undefined,
        },
        { onSuccess: reset, onError },
      );
    }
  };

  const busy = save.isPending || rename.isPending;
  const canSubmit = editing
    ? nickname.trim() !== '' && fullName.trim() !== ''
    : corridorId !== '' &&
      nickname.trim() !== '' &&
      fullName.trim() !== '' &&
      detail.trim() !== '' &&
      (delivery !== 'bank' || bankName.trim() !== '');

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      <PageHeader title={t('remit.recipientsTitle')} back="/remit" />

      {!adding && !editing && (
        <Button
          block
          className="mb-4"
          onClick={() => {
            reset();
            setAdding(true);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden /> {t('remit.addRecipient')}
        </Button>
      )}

      {(adding || editing) && (
        <form
          onSubmit={submit}
          className="mb-6 flex flex-col gap-4 rounded-xl border border-border bg-surface p-4 shadow-e1 animate-scale-in"
        >
          <h2 className="text-sm font-semibold text-text">
            {editing ? t('remit.editing', { nickname: editing.nickname }) : t('remit.newRecipient')}
          </h2>

          {!editing && (
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-text">{t('remit.corridor')}</span>
              <select
                value={corridorId}
                onChange={(e) => setCorridorId(e.target.value)}
                required
                className="rounded-lg border border-border bg-surface px-3 py-2.5 text-sm text-text focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
              >
                <option value="">{t('remit.chooseCorridor')}</option>
                {(corridors ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.sendCountry} → {c.receiveCountry} ({c.receiveAsset})
                  </option>
                ))}
              </select>
            </label>
          )}

          <Field
            label={t('remit.nickname')}
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            hint={t('remit.nicknameHint')}
            autoComplete="off"
          />

          <Field
            label={t('remit.fullName')}
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            hint={t('remit.fullNameHint')}
            autoComplete="off"
          />

          {!editing && (
            <>
              <fieldset>
                <legend className="mb-1.5 text-xs font-medium text-text">{t('remit.howReceive')}</legend>
                <div className="flex flex-wrap gap-2">
                  {(Object.keys(DELIVERY_LABEL) as DeliveryMethod[]).map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setDelivery(d)}
                      aria-pressed={delivery === d}
                      className={cn(
                        'rounded-full border px-3 py-1.5 text-sm font-medium transition-colors',
                        'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                        delivery === d
                          ? 'border-primary bg-primary text-primary-fg'
                          : 'border-border bg-surface text-text hover:bg-surface-2',
                      )}
                    >
                      {t(DELIVERY_LABEL[d])}
                    </button>
                  ))}
                </div>
              </fieldset>

              <Field
                label={
                  delivery === 'wallet'
                    ? t('remit.walletNumber')
                    : delivery === 'bank'
                      ? t('remit.accountNumber')
                      : t('remit.pickupPhone')
                }
                value={detail}
                onChange={(e) => setDetail(e.target.value)}
                hint={t('remit.detailWarn')}
                autoComplete="off"
              />
            </>
          )}

          {(delivery === 'bank' || editing?.bankName) && (
            <Field
              label={t('remit.bankName')}
              value={bankName}
              onChange={(e) => setBankName(e.target.value)}
              autoComplete="off"
            />
          )}

          {editing && (
            <p className="rounded-lg bg-info/10 px-3 py-2 text-xs text-info">
              {t('remit.editNotice')}
            </p>
          )}

          {formError && (
            <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {formError}
            </p>
          )}

          <div className="flex gap-2">
            <Button type="submit" disabled={!canSubmit || busy}>
              {busy ? t('insights.savingBudget') : editing ? t('remit.saveChanges') : t('remit.addAction')}
            </Button>
            <Button type="button" variant="ghost" onClick={reset} disabled={busy}>
              {t('action.cancel')}
            </Button>
          </div>
        </form>
      )}

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={3} />}

      {recipients?.length === 0 && !adding && (
        <EmptyState
          icon={Users}
          title={t('remit.noRecipients')}
          body={t('remit.noRecipientsBody')}
        />
      )}

      {recipients && recipients.length > 0 && (
        <ul className="flex flex-col gap-3">
          {recipients.map((r, i) => (
            <li
              key={r.id}
              className="rounded-xl border border-border bg-surface p-4 shadow-e1 animate-fade-up"
              style={{ animationDelay: `${Math.min(i, 8) * 40}ms` }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate font-semibold text-text">{r.nickname}</h3>
                  <p className="truncate text-sm text-muted">{r.fullName}</p>
                  <p className="mt-1 truncate text-xs text-muted">
                    {t(DELIVERY_LABEL[r.delivery])} ·{' '}
                    {/*
                      Masked, because the service never returns the full
                      destination once saved. Enough to recognise which account
                      this is; not enough to be worth exfiltrating.
                    */}
                    <Ltr className="font-mono">{r.detailMasked}</Ltr>
                    {r.bankName && ` · ${r.bankName}`}
                  </p>
                </div>

                <div className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    onClick={() => startEdit(r)}
                    aria-label={`Edit ${r.nickname}`}
                    className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-text focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <Pencil className="h-4 w-4" aria-hidden />
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmId(r.id)}
                    aria-label={`Delete ${r.nickname}`}
                    className="rounded-md p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={confirmId !== null}
        title={t('remit.deleteRecipient')}
        description={t('remit.deleteRecipientBody')}
        confirmLabel={t('action.remove')}
        tone="danger"
        onConfirm={() => {
          if (confirmId) forget.mutate(confirmId);
          setConfirmId(null);
        }}
        onCancel={() => setConfirmId(null)}
      />
    </div>
  );
}
