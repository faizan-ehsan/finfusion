'use client';

import { BadgeCheck, Loader2 } from 'lucide-react';
import { ErrorState } from './shared';
import { useT } from '@/lib/i18n';

/** Mirrors `TitleFetchResult` from the payments service — `bankName`, not `bank`. */
export interface FetchedTitle {
  iban: string;
  formatted: string;
  title: string;
  bankName: string;
  internal: boolean;
}

/**
 * `TitleFetchCard` (M03 §3) — shows who an IBAN actually belongs to.
 *
 * ## The one component on the transfer screen that prevents a real loss
 *
 * An IBAN is 24 characters of noise and nobody proofreads one successfully.
 * Resolving it to an account holder's *name* converts "did I type this right?"
 * — a question a human cannot answer — into "is this the right person?", which
 * they can. The warning below the name is deliberately plain: this is the last
 * moment before an irreversible transfer.
 */
export function TitleFetchCard({
  loading,
  title,
  error,
}: {
  loading: boolean;
  title: FetchedTitle | null;
  error: string | null;
}) {
  const t = useT();
  if (loading) {
    return (
      <div className="mt-3 flex items-center gap-3 rounded-lg border border-border p-4 text-sm text-muted">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t('p.tf.looking')}
      </div>
    );
  }

  if (error) return <ErrorState message={error} />;
  if (!title) return null;

  return (
    <div
      className="mt-3 animate-fade-up rounded-lg border border-success/30 bg-success/8 p-4"
      // Announced, because the name arriving is the event the user is waiting
      // for and they may not be looking at this part of the form.
      aria-live="polite"
    >
      <div className="flex items-start gap-3">
        <BadgeCheck className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
        <div className="min-w-0">
          <p className="font-semibold">{title.title}</p>
          <p className="text-sm text-muted">
            {title.bankName}
            {title.internal && ` · ${t('p.tf.internal')}`}
          </p>
          <p className="mt-2 text-xs text-muted">
            {t('p.tf.warn')}
          </p>
        </div>
      </div>
    </div>
  );
}
