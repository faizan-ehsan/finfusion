'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/stores/auth';
import { PageLoading } from '@/components/ui/page-loading';
import { LiveNotifications } from '@/components/app/live-notifications';
import { MerchantProvider, useM } from '@/lib/use-merchant';
import { MerchantShell } from '@/components/merchant/shell';
import { ApiErrorNotice } from '@/components/merchant/ui';

/**
 * The merchant portal's gate (ADR-016): a signed-in FinFusion user, who belongs
 * to a business. One sign-in — a merchant's staff are FinFusion users, and the
 * portal is the same identity in a different role.
 *
 * Signed out → the sign-in page, which brings them back here (`?next=`).
 * Signed in with no business → onboarding, the only portal page that makes
 * sense without one (it is also where an invitation to join one is accepted).
 */
export default function MerchantLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const authenticated = useAuth((s) => s.authenticated);
  const hydrated = useAuth((s) => s.hydrated);
  const hydrate = useAuth((s) => s.hydrate);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  useEffect(() => {
    if (hydrated && !authenticated) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [hydrated, authenticated, router, pathname]);

  if (!hydrated || !authenticated) return <PageLoading />;

  return (
    <MerchantProvider>
      <Gate>{children}</Gate>
      <LiveNotifications />
    </MerchantProvider>
  );
}

function Gate({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { businesses, loading, error, refresh } = useM();
  const onboarding = pathname === '/m/onboard';
  const none = !loading && !error && businesses.length === 0;

  useEffect(() => {
    if (none && !onboarding) router.replace('/m/onboard');
  }, [none, onboarding, router]);

  if (loading) {
    return (
      <MerchantShell bare>
        <PageLoading />
      </MerchantShell>
    );
  }
  if (error) {
    return (
      <MerchantShell bare>
        <div className="mx-auto max-w-lg">
          <ApiErrorNotice error={error} onRetry={() => void refresh()} />
        </div>
      </MerchantShell>
    );
  }
  if (none) return <MerchantShell bare>{onboarding ? children : <PageLoading />}</MerchantShell>;
  return <MerchantShell>{children}</MerchantShell>;
}
