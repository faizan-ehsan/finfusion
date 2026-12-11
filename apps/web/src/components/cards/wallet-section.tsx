'use client';

import { useState } from 'react';
import { Nfc, Smartphone, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StepUpDialog } from '@/components/step-up-dialog';
import { ErrorState } from '@/components/pay/shared';
import { useProvisionWallet, useRemoveWallet, useWalletTap } from '@/lib/use-cards';
import type { Card, Wallet, WalletToken } from '@/lib/cards';
import { useT } from '@/lib/i18n';

/**
 * Apple Pay / Google Pay on the card screen (P5.11).
 *
 * P05 §Outputs and the screens doc both ask for "add to wallet (mock)", and
 * "mock" there means the *provider* is simulated — the token is real: a row
 * with its own lifecycle that the network accepts, that the card's freeze and
 * limits apply to, and that can be removed without touching the card. The tap
 * button below proves that on screen rather than asserting it.
 *
 * Adding is step-up gated on the server, so the same "prove it's you" dialog
 * the reveal uses opens here and the add is retried once it closes verified.
 */

/** The demo tap: a small contactless purchase at the grocer, domestic and card-present. */
const TAP = { merchantId: 'mrc-daily-grocer', merchant: 'Daily Grocer', amount: '4.20' };

export function WalletSection({ card, tokens }: { card: Card; tokens: WalletToken[] }) {
  const t = useT();
  const provision = useProvisionWallet(card.id);
  const remove = useRemoveWallet(card.id);
  const tap = useWalletTap(card.id);

  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [device, setDevice] = useState('');
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const active = tokens.filter((tk) => tk.status === 'active');
  const blocked =
    card.type === 'disposable'
      ? t('cards.walletSingleUse')
      : card.status !== 'active'
        ? t('cards.walletFrozen')
        : null;
  const walletName = (w: Wallet) => (w === 'apple_pay' ? 'Apple Pay' : 'Google Pay');

  function add() {
    if (!wallet || !device.trim()) return;
    provision.mutate(
      { wallet, deviceName: device.trim() },
      {
        onSuccess: (tk) => {
          setDone(t('cards.walletAdded', { wallet: tk.walletName, device: tk.deviceName }));
          setWallet(null);
          setDevice('');
        },
        onError: (e) => {
          if (/step[_ -]?up/i.test(e.message)) setStepUpOpen(true);
        },
      },
    );
  }

  return (
    <section className="mt-8" aria-labelledby="wallets-heading">
      <h2 id="wallets-heading" className="text-sm font-bold tracking-[0.12em] text-muted">
        {t('cards.walletTitle').toUpperCase()}
      </h2>
      <p className="mt-1 text-sm text-muted">{t('cards.walletBody')}</p>

      {active.length === 0 ? (
        <p className="mt-3 text-sm text-muted">{t('cards.walletNone')}</p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2">
          {active.map((tk) => (
            <li
              key={tk.id}
              className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2.5"
            >
              <Smartphone className="h-5 w-5 shrink-0 text-primary" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-text">{tk.walletName}</p>
                <p className="truncate text-xs text-muted">
                  {t('cards.walletDevice', { device: tk.deviceName, last4: tk.dpanLast4 })}
                </p>
              </div>
              {card.status === 'active' && (
                <Button
                  size="sm"
                  variant="outline"
                  loading={tap.isPending && tap.variables?.tokenId === tk.id}
                  title={t('cards.walletTapHint', { amount: `${TAP.amount} ${card.asset}`, merchant: TAP.merchant })}
                  onClick={() =>
                    tap.mutate(
                      { tokenId: tk.id, merchantId: TAP.merchantId, amount: TAP.amount },
                      {
                        onSuccess: (r) =>
                          setDone(t('cards.walletTapped', { amount: `${r.amount} ${r.asset}`, wallet: tk.walletName })),
                      },
                    )
                  }
                >
                  <Nfc className="h-4 w-4" aria-hidden /> {t('cards.walletTap')}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`${t('cards.walletRemove')} — ${tk.walletName}, ${tk.deviceName}`}
                loading={remove.isPending && remove.variables === tk.id}
                onClick={() => remove.mutate(tk.id, { onSuccess: () => setDone(t('cards.walletRemoved')) })}
              >
                <Trash2 className="h-4 w-4" aria-hidden />
                <span className="sr-only sm:not-sr-only">{t('cards.walletRemove')}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}

      {blocked ? (
        <p className="mt-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-muted">{blocked}</p>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {(['apple_pay', 'google_pay'] as const).map((w) => (
            <Button
              key={w}
              size="sm"
              variant={wallet === w ? 'primary' : 'outline'}
              aria-pressed={wallet === w}
              onClick={() => setWallet(wallet === w ? null : w)}
            >
              {w === 'apple_pay' ? t('cards.addApplePay') : t('cards.addGooglePay')}
            </Button>
          ))}
        </div>
      )}

      {wallet && !blocked && (
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className="block min-w-[12rem] flex-1">
            <span className="mb-1 block text-xs font-medium text-muted">{t('cards.deviceName')}</span>
            <input
              value={device}
              maxLength={60}
              placeholder={t('cards.deviceNamePlaceholder')}
              onChange={(e) => setDevice(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && add()}
              className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            />
          </label>
          <Button size="sm" loading={provision.isPending} disabled={!device.trim()} onClick={add}>
            {t('cards.walletAdd')}
          </Button>
        </div>
      )}

      {provision.error && !stepUpOpen && !/step[_ -]?up/i.test(provision.error.message) && (
        <div className="mt-3">
          <ErrorState message={provision.error.message} />
        </div>
      )}
      {tap.error && (
        <div className="mt-3">
          <ErrorState message={tap.error.message} />
        </div>
      )}
      <p aria-live="polite" className="mt-2 text-sm text-success">
        {done ?? ''}
      </p>

      {stepUpOpen && wallet && (
        <StepUpDialog
          reason={t('cards.walletStepUp', { last4: card.last4, wallet: walletName(wallet) })}
          onCancel={() => setStepUpOpen(false)}
          onVerified={() => {
            setStepUpOpen(false);
            add();
          }}
        />
      )}
    </section>
  );
}
