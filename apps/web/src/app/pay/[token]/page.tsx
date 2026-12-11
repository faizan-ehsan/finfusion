'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Check, Lock, ShieldQuestion } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Logo } from '@/components/ui/logo';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { useT } from '@/lib/i18n';
import { Amount, ErrorState, RowSkeleton } from '@/components/pay/shared';

interface PublicLink {
  amount: string | null;
  asset: string;
  title: string | null;
  payeeName: string;
  reusable: boolean;
}

/**
 * `/pay/[token]` — pay a link without an account (M03 §8, guest checkout).
 *
 * ## The only unauthenticated screen that moves money
 *
 * Everything here follows from that. It sits outside the `(app)` layout so no
 * session is assumed, and every failure — forged token, unknown, cancelled,
 * expired, one-time already paid — is the *same* message. A visitor either can
 * pay or cannot; which of five reasons applies is not theirs to enumerate, and
 * distinguishing them would let someone probe which links exist.
 */
export default function GuestPayPage() {
  const t = useT();
  const { token } = useParams<{ token: string }>();

  const [link, setLink] = useState<PublicLink | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [amount, setAmount] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paid, setPaid] = useState<{ amount: string; asset: string } | null>(null);
  const [paymentId] = useState(() => crypto.randomUUID());

  useEffect(() => {
    fetch(`/api/v1/links/${encodeURIComponent(token)}`)
      .then(async (r) => {
        if (!r.ok) {
          setNotFound(true);
          return;
        }
        const body = (await r.json()) as PublicLink;
        setLink(body);
        if (body.amount) setAmount(body.amount);
      })
      .catch(() => setNotFound(true));
  }, [token]);

  const pay = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/links/${encodeURIComponent(token)}/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The id is minted client-side and echoed on retry, so a flaky network
        // produces a replay rather than a second payment. A guest has no account
        // for an Idempotency-Key to be scoped to, so this is the substitute.
        body: JSON.stringify({
          paymentId,
          ...(link?.amount ? {} : { amount }),
          ...(name ? { guestName: name } : {}),
        }),
      });
      const body = (await res.json()) as { amount?: string; asset?: string; error?: { message: string } };
      if (!res.ok) {
        setError(body.error?.message ?? t('p.gp.failed'));
        return;
      }
      setPaid({ amount: body.amount ?? amount, asset: body.asset ?? link!.asset });
    } catch {
      setError(t('p.gp.failed'));
    } finally {
      setBusy(false);
    }
  };

  const valid = Boolean(link?.amount) || (/^\d+(\.\d{1,2})?$/.test(amount) && Number(amount) > 0);

  return (
    <main className="grid min-h-screen place-items-center bg-bg px-4 py-10">
      <div className="w-full max-w-md">
        {/* A guest has no settings page, so the language and theme switches
            live here — the same pair the hosted checkout carries. */}
        <div className="mb-6 flex items-center justify-between">
          <Logo />
          <div className="flex items-center gap-2">
            <LanguageToggle />
            <ThemeToggle />
          </div>
        </div>

        {notFound && (
          <div className="rounded-xl border border-border bg-surface p-8 text-center">
            <ShieldQuestion className="mx-auto h-10 w-10 text-muted" aria-hidden />
            <h1 className="mt-4 font-display text-xl font-bold">{t('p.gp.gone')}</h1>
            <p className="mx-auto mt-2 max-w-xs text-sm text-muted">
              {t('p.gp.goneBody')}
            </p>
          </div>
        )}

        {!link && !notFound && <RowSkeleton rows={4} />}

        {paid && (
          <div className="animate-scale-in rounded-xl border border-border bg-surface p-8 text-center">
            <div className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-success/12">
              <Check className="h-8 w-8 text-success" aria-hidden />
            </div>
            <h1 className="mt-4 font-display text-2xl font-bold">{t('p.gp.paid')}</h1>
            <p className="mt-1 text-muted">
              {t('p.gp.paidLine', { amount: paid.amount, asset: paid.asset, name: link?.payeeName ?? '' })}
            </p>
            <p className="mt-4 text-xs text-muted">
              {t('p.gp.keep')}
            </p>
          </div>
        )}

        {link && !paid && (
          <div className="animate-fade-up rounded-xl border border-border bg-surface p-6">
            <p className="text-center text-sm text-muted">{t('p.gp.pay')}</p>
            <p className="mt-1 text-center font-display text-xl font-bold">{link.payeeName}</p>
            {link.title && <p className="text-center text-sm text-muted">{link.title}</p>}

            <div className="my-6 text-center">
              {link.amount ? (
                <Amount value={link.amount} asset={link.asset} size="hero" />
              ) : (
                <div className="relative">
                  <input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                    placeholder="0.00"
                    dir="ltr"
                    aria-label={t('p.gp.amount')}
                    className="h-20 w-full rounded-xl border border-border bg-bg px-4 pe-20 text-center font-display text-4xl font-bold tabular-nums outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                  />
                  <span className="pointer-events-none absolute end-5 top-1/2 -translate-y-1/2 font-semibold text-muted">
                    {link.asset}
                  </span>
                </div>
              )}
            </div>

            <div className="mb-4">
              <label htmlFor="guest-name" className="mb-2 block text-sm font-medium">
                {t('p.gp.name')} <span className="font-normal text-muted">{t('p.gp.optional')}</span>
              </label>
              <input
                id="guest-name"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('p.gp.namePh')}
                className="h-12 w-full rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              />
            </div>

            {error && <ErrorState message={error} />}

            <Button block size="lg" disabled={!valid} loading={busy} onClick={() => void pay()}>
              <Lock className="h-4 w-4" aria-hidden /> {t('p.gp.payBtn', { amount: link.amount ?? amount, asset: link.asset })}
            </Button>

            <p className="mt-4 text-center text-xs text-muted">
              {t('p.gp.demo')}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
