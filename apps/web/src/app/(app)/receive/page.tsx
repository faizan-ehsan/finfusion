'use client';

import { useEffect, useState } from 'react';
import { QrCode, Share2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { QrDisplay } from '@/components/pay/qr-display';
import { CopyField, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { payments } from '@/lib/payments';
import { api } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * `/receive` — get paid (web screen 26).
 *
 * ## Why the QR encodes a URL and not just a tag
 *
 * A bare `@ayesha` only means something to an app that already knows what to do
 * with it. A URL works in *any* camera app: it opens the web flow, which can then
 * hand off to the app if it is installed. A QR nobody outside the app can use is
 * a QR that fails at the one moment it matters — someone else's phone.
 *
 * ## Dynamic amount
 *
 * M03 §2 asks for "dynamic QR w/ amount". Setting an amount rewrites the encoded
 * URL, so the payer sees the figure prefilled instead of typing it — which is
 * both faster and one fewer place to mistype.
 */
export default function ReceivePage() {
  const t = useT();
  const [tag, setTag] = useState<string | null>(null);
  const [iban, setIban] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [asset] = useState('USD');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Waits for the session, like every other authenticated read. Firing on mount
  // races the token restore, and a 401 here silently produced "you have no
  // @tag" for someone who has one.
  const hydrated = useAuth((s) => s.hydrated);

  useEffect(() => {
    if (!hydrated) return;
    Promise.all([
      api.get<{ tag: string | null }>('/profile'),
      payments.myIban().catch(() => null),
    ])
      .then(([profile, bank]) => {
        setTag(profile.tag);
        setIban(bank?.iban ?? null);
      })
      .catch(() => setError(t('p.rcv.loadFailed')))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` only shapes the message
  }, [hydrated]);

  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const handle = tag ? `@${tag}` : '';
  const qrValue = handle
    ? `${origin}/send?to=${encodeURIComponent(handle)}${
        amount && Number(amount) > 0 ? `&amount=${amount}&asset=${asset}` : ''
      }`
    : '';

  const share = async () => {
    if (!qrValue) return;
    // The Web Share API opens the native sheet where it exists; elsewhere the
    // copy buttons below are the fallback, so nothing is lost.
    if (navigator.share) {
      await navigator.share({ title: t('p.rcv.shareTitle'), url: qrValue }).catch(() => undefined);
    } else {
      await navigator.clipboard.writeText(qrValue);
    }
  };

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.rcv.title')} />

      {error && <ErrorState message={error} />}
      {loading && <RowSkeleton rows={3} />}

      {!loading && !error && (
        <div className="space-y-6 animate-fade-up">
          <div className="flex flex-col items-center rounded-xl border border-border bg-surface p-6">
            {qrValue ? (
              <>
                <QrDisplay
                  value={qrValue}
                  label={amount ? t('p.rcv.qrLabelAmount', { handle, amount, asset }) : t('p.rcv.qrLabel', { handle })}
                />
                <p className="mt-4 font-display text-xl font-bold" dir="ltr">{handle}</p>
                <p className="text-sm text-muted">
                  {amount && Number(amount) > 0 ? t('p.rcv.asking', { amount, asset }) : t('p.rcv.any')}
                </p>
              </>
            ) : (
              <div className="py-10 text-center">
                <QrCode className="mx-auto h-10 w-10 text-muted" aria-hidden />
                <p className="mt-3 font-medium">{t('p.rcv.claim')}</p>
                <p className="mt-1 text-sm text-muted">
                  {t('p.rcv.claimBody')}
                </p>
                <Button className="mt-4" onClick={() => (window.location.href = '/settings/profile')}>
                  {t('p.rcv.choose')}
                </Button>
              </div>
            )}
          </div>

          {qrValue && (
            <>
              <div>
                <label htmlFor="ask" className="mb-2 block text-sm font-medium">
                  {t('p.rcv.ask')} <span className="font-normal text-muted">{t('p.send.optional')}</span>
                </label>
                <div className="relative">
                  <input
                    id="ask"
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                    placeholder="0.00"
                    dir="ltr"
                    className="h-12 w-full rounded-md border border-border bg-bg px-4 pe-16 tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                  />
                  <span className="pointer-events-none absolute end-4 top-1/2 -translate-y-1/2 text-sm font-semibold text-muted">
                    {asset}
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-muted">
                  {t('p.rcv.askHint')}
                </p>
              </div>

              <Button variant="outline" block onClick={() => void share()}>
                <Share2 className="h-4 w-4" aria-hidden /> {t('p.rcv.share')}
              </Button>

              <div className="space-y-3">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
                  {t('p.rcv.or')}
                </h2>
                <CopyField label={t('p.rcv.tag')} value={handle} mono={false} />
                {iban && <CopyField label={t('p.rcv.iban')} value={iban} />}
              </div>

              <p className={cn('text-center text-xs text-muted')}>
                {t('p.rcv.safe')}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
