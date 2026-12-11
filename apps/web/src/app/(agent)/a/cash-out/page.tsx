'use client';

import { useT } from '@/lib/i18n';
import { GPage } from '@/components/growth/ui';
import { CashOpForm } from '@/components/growth/cash-op-form';

/** Agent #5 — Cash-out: customer code + amount + OTP → the money moves, and a receipt. */
export default function CashOutPage() {
  const t = useT();
  return (
    <GPage title={t('g.cash.titleOut')} wide={false}>
      <CashOpForm kind="cash_out" />
    </GPage>
  );
}
