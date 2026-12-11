'use client';

import { use } from 'react';
import { CaseReview } from '@/components/admin/case-review';

export default function KycCaseReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <CaseReview caseId={id} kind="KYC" backHref="/admin/kyc" />;
}
