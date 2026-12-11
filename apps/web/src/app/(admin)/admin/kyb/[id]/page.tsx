'use client';

import { use } from 'react';
import { CaseReview } from '@/components/admin/case-review';

export default function KybCaseReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <CaseReview caseId={id} kind="KYB" backHref="/admin/kyb" />;
}
