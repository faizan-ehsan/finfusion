'use client';

import { useT } from '@/lib/i18n';
import { GPage } from '@/components/growth/ui';
import { CashOpForm } from '@/components/growth/cash-op-form';

/** Agent #4 — Cash-in: customer code + amount + OTP → the money moves, and a receipt. */
export default function CashInPage() {
  const t = useT();
  return (
    <GPage title={t('g.cash.titleIn')} wide={false}>
      <CashOpForm kind="cash_in" />
    </GPage>
  );
}
