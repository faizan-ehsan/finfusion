'use client';

import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { RefreshCw, History, Star, X } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { BillerGrid } from '@/components/bills/biller-grid';
import { useBillers, useForgetBiller, useSavedBillers } from '@/lib/use-payments-ii';
import { useT } from '@/lib/i18n';
import type { Biller } from '@/lib/payments-ii';

/**
 * `/bills` — the biller directory (web screen 35).
 *
 * ## Saved billers come first, and they are a different kind of thing
 *
 * The screens doc asks for "recent/saved first". They are not just the top of
 * the same list: a saved biller carries a **reference number**, so tapping one
 * goes straight to a bill lookup, while tapping a biller from the grid goes to a
 * form asking for the reference. Rendering them as one list would make two
 * different destinations look identical.
 *
 * Nobody pays a new electricity company each month. The grid below is for the
 * first time; the row of saved billers is for every time after that, and it is
 * the reason this screen is usually a single tap.
 */
export default function BillsPage() {
  const t = useT();
  const router = useRouter();
  const { billers, isLoading, error, refetch } = useBillers();
  const { saved } = useSavedBillers();
  const forget = useForgetBiller();

  const open = (b: Biller) => router.push(`/bills/${b.id}`);

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('bills.title')} />

      <div className="mb-6 flex flex-wrap gap-2">
        <Link href="/bills/autopay">
          <Button variant="outline" size="sm">
            <RefreshCw className="h-4 w-4" aria-hidden /> {t('bills.autopay')}
          </Button>
        </Link>
        <Link href="/bills/history">
          <Button variant="outline" size="sm">
            <History className="h-4 w-4" aria-hidden /> {t('bills.history')}
          </Button>
        </Link>
      </div>

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={4} />}

      {billers && (
        <BillerGrid billers={billers} onSelect={open}>
          {saved && saved.length > 0 && (
            <section aria-labelledby="saved-heading">
              <h2
                id="saved-heading"
                className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-text"
              >
                <Star className="h-4 w-4 text-accent" aria-hidden /> {t('bills.saved')}
              </h2>
              <ul className="flex flex-col gap-2">
                {saved.map((s) => (
                  <li
                    key={s.id}
                    className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2.5 shadow-e1"
                  >
                    {/*
                      Straight to the bill: a saved biller already knows the
                      reference, so asking for it again would be asking the user
                      to retype something we stored on their behalf.
                    */}
                    <Link
                      href={`/bills/${s.billerId}?reference=${encodeURIComponent(s.reference)}`}
                      className="min-w-0 flex-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <span className="block truncate text-sm font-medium text-text">
                        {s.nickname ?? s.billerName}
                      </span>
                      <span className="block truncate font-mono text-xs text-muted">
                        {s.reference}
                      </span>
                    </Link>
                    <button
                      type="button"
                      onClick={() => forget.mutate(s.id)}
                      disabled={forget.isPending}
                      aria-label={`Remove ${s.nickname ?? s.billerName}`}
                      className="shrink-0 rounded-md p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <X className="h-4 w-4" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </BillerGrid>
      )}

      {billers?.length === 0 && (
        <EmptyState
          icon={History}
          title={t('bills.noBillers')}
          body={t('bills.noBillersBody')}
        />
      )}
    </div>
  );
}
