'use client';

import { Info } from 'lucide-react';
import { useT } from '@/lib/i18n';

/**
 * Persistent "DEMO MODE — no real money" banner shown across the app.
 *
 * Dark mode uses a deeper violet than the `demo` token: white on the dark
 * theme's #a78bfa is 2.7:1, under the 4.5:1 WCAG AA asks of 12px text. White on
 * #5b21b6 is 9:1, and the light theme's #7c3aed is already 5.7:1.
 */
export function DemoBanner() {
  const t = useT();
  return (
    <div
      role="note"
      className="sticky top-0 z-50 flex items-center justify-center gap-2 bg-demo px-4 py-1.5 text-center text-xs font-medium text-white dark:bg-[#5b21b6]"
    >
      <Info className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{t('chrome.demoBanner')}</span>
    </div>
  );
}
