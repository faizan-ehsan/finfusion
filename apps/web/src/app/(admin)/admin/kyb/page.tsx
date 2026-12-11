'use client';

import { CaseQueue } from '@/components/admin/case-queue';
import { useT } from '@/lib/i18n';

export default function KybQueuePage() {
  const t = useT();
  return (
    <CaseQueue
      kind="KYB"
      detailBase="/admin/kyb"
      title={t('o.q.kybTitle')}
      subtitle={t('o.q.kybSubtitle')}
    />
  );
}
