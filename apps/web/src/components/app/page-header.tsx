'use client';

import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { useT } from '@/lib/i18n';

/**
 * Simple page header for authenticated sub-pages, with a back link.
 *
 * Carries the language switch as well as the theme switch (P6.11): the
 * signed-in screens had no way to change language except from the three that
 * drew their own header, so an Urdu reader landing on a translated screen from
 * a notification could not get there, or back.
 */
export function PageHeader({ title, back = '/home' }: { title: string; back?: string }) {
  const t = useT();
  return (
    <header className="mb-8 flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <Link
          href={back}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-border text-muted transition-colors hover:bg-surface-2 hover:text-text"
          aria-label={t('action.back')}
        >
          {/* The arrow points the way back, which in Urdu is to the right. */}
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
        </Link>
        <h1 className="truncate text-xl font-bold tracking-tight text-text">{title}</h1>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <LanguageToggle />
        <ThemeToggle />
      </div>
    </header>
  );
}
