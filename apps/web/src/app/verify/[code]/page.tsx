'use client';

import { useParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { BadgeCheck, ShieldX } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { statementsApi } from '@/lib/growth-api';
import { Logo } from '@/components/ui/logo';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { DateText, DefinitionList, Money, Mono } from '@/components/growth/ui';
import { RowSkeleton } from '@/components/pay/shared';

/**
 * Public — anyone handed a proof-of-funds letter checks it here, without
 * signing in. It shows what the letter itself showed, and nothing more: the
 * holder's name as printed, the wallet, the amount, the date, the addressee.
 */
export default function VerifyLetterPage() {
  const t = useT();
  const { code } = useParams<{ code: string }>();
  const q = useQuery({
    queryKey: ['verify', code],
    queryFn: () => statementsApi.verify(code),
    retry: false,
  });
  const v = q.data;
  return (
    <div className="bg-hero min-h-screen px-4 py-10">
      <div className="mx-auto max-w-lg">
        <header className="mb-8 flex items-center justify-between">
          <Link href="/">
            <Logo />
          </Link>
          <LanguageToggle />
        </header>
        <main className="rounded-2xl border border-border bg-surface p-6 shadow-e2">
          <h1 className="font-display text-xl font-bold">{t('g.verify.title')}</h1>
          <p className="mt-1 text-sm text-muted">
            {t('g.verify.reference')} <Mono>{code}</Mono>
          </p>
          <div className="mt-6">
            {q.isLoading && <RowSkeleton rows={3} />}
            {(q.error || (v && !v.valid)) && (
              <div
                role="alert"
                className="flex items-start gap-3 rounded-xl border border-danger/30 bg-danger/5 p-4"
              >
                <ShieldX className="h-6 w-6 shrink-0 text-danger" aria-hidden />
                <div>
                  <p className="font-semibold text-danger">{t('g.verify.invalid')}</p>
                  <p className="text-sm text-muted">{t('g.verify.invalidBody')}</p>
                </div>
              </div>
            )}
            {v?.valid && (
              <>
                <div
                  role="status"
                  className="mb-5 flex items-start gap-3 rounded-xl border border-success/30 bg-success/5 p-4"
                >
                  <BadgeCheck className="h-6 w-6 shrink-0 text-success" aria-hidden />
                  <div>
                    <p className="font-semibold text-success">{t('g.verify.valid')}</p>
                    <p className="text-sm text-muted">{t('g.verify.validBody')}</p>
                  </div>
                </div>
                <DefinitionList
                  items={[
                    { label: t('g.verify.holder'), value: <bdi>{v.holder}</bdi> },
                    {
                      label: t('g.verify.amount'),
                      value: <Money value={v.total} asset={v.asset} strong />,
                    },
                    { label: t('g.verify.asOf'), value: <DateText iso={v.asOf} time /> },
                    {
                      label: t('g.verify.addressee'),
                      value: <bdi>{v.addressee ?? '—'}</bdi>,
                      hidden: !v.addressee,
                    },
                  ]}
                />
              </>
            )}
          </div>
          <p className="mt-6 text-xs text-muted">{t('g.verify.footer')}</p>
        </main>
      </div>
    </div>
  );
}
