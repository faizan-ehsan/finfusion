'use client';

import { CaseQueue } from '@/components/admin/case-queue';
import { useT } from '@/lib/i18n';

export default function KycQueuePage() {
  const t = useT();
  return (
    <CaseQueue
      kind="KYC"
      detailBase="/admin/kyc"
      title={t('o.q.kycTitle')}
      subtitle={t('o.q.kycSubtitle')}
    />
  );
}
