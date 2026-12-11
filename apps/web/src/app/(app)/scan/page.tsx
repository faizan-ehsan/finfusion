'use client';

import { Suspense, useCallback } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { PageHeader } from '@/components/app/page-header';
import { QrScanner } from '@/components/pay/qr-scanner';
import { useT } from '@/lib/i18n';

/**
 * `/scan` — the QR scanner screen (M03 §2).
 *
 * The camera work lives in `QrScanner`; this page owns only the decision of
 * *where a scanned payload leads*, which is the part that differs per caller.
 */
export default function ScanPage() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-lg px-4 py-8" aria-busy />}>
      <ScanScreen />
    </Suspense>
  );
}

function ScanScreen() {
  const t = useT();
  const router = useRouter();
  const next = useSearchParams().get('next') ?? '/send';

  const route = useCallback(
    (raw: string) => {
      const value = raw.trim();
      try {
        const url = new URL(value);
        // Only follow *our own* origin. A QR is attacker-supplied input, and
        // navigating wherever it points would make the scanner an open redirect
        // that a stranger controls. A business's counter QR, payment link,
        // invoice or subscription offer is a URL on this origin (the merchant
        // service builds them from WEB_URL), so it opens its hosted page here.
        if (url.origin === window.location.origin) {
          router.replace(url.pathname + url.search);
          return;
        }
      } catch {
        // Not a URL — treat it as a handle below.
      }
      const tag = value.startsWith('@') ? value : `@${value.replace(/^finfusion:/i, '')}`;
      router.replace(`${next}?to=${encodeURIComponent(tag)}`);
    },
    [router, next],
  );

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('c.scan.title')} back={next} />
      <QrScanner onScan={route} />
    </div>
  );
}
