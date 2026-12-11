'use client';

import { useParams } from 'next/navigation';
import Link from 'next/link';
import { PageHeader } from '@/components/app/page-header';
import { ReceiptView } from '@/components/pay/receipt-view';
import { useT } from '@/lib/i18n';

/** `/receipts/[id]` — view and print a receipt (web screen 16). */
export default function ReceiptViewerPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('p.rc.title')} back={`/activity/${id}`} />

      <ReceiptView activityId={id} />

      <p className="mt-4 text-center text-xs text-muted">
        <Link href={`/activity/${id}`} className="underline">
          {t('p.rc.back')}
        </Link>
      </p>
    </div>
  );
}
