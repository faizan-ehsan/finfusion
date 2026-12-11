'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/stores/auth';
import { PageLoading } from '@/components/ui/page-loading';
import { LiveNotifications } from '@/components/app/live-notifications';

/**
 * Shared chrome and the auth gate for every signed-in page.
 *
 * ## Why the gate lives here and not in each page
 *
 * It used to live in each page — and only three of them remembered. `/home`,
 * `/kyc` and the admin layout called `hydrate()` and redirected; the fourteen
 * P3.9 screens did neither. Two consequences, both real:
 *
 * 1. Those routes rendered for a signed-out visitor instead of redirecting.
 * 2. `hydrated` never became true on them, so anything waiting on it waited
 *    forever. The recipient picker sat on a skeleton with no request ever sent.
 *
 * A guard that every page has to remember to apply is a guard that some page
 * will forget. Hoisting it to the layout makes it structural: a route is
 * protected because of where it lives, not because someone remembered.
 *
 * The loading state is deliberate rather than rendering children immediately.
 * Painting a signed-in shell before knowing whether there is a session is what
 * produced the "app looks fine but every call 401s" state this replaces.
 */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  // Selectors, not `useAuth()`. Subscribing to the whole store here re-renders
  // every page in the app on any auth write, and this layout wraps all of them.
  const authenticated = useAuth((s) => s.authenticated);
  const hydrated = useAuth((s) => s.hydrated);
  const hydrate = useAuth((s) => s.hydrate);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  useEffect(() => {
    if (hydrated && !authenticated) {
      const here = `${window.location.pathname}${window.location.search}`;
      router.replace(`/login?next=${encodeURIComponent(here)}`);
    }
  }, [hydrated, authenticated, router]);

  return (
    <div className="bg-hero min-h-[calc(100vh-30px)]">
      {hydrated && authenticated ? (
        <>
          {children}
          {/* One socket for the signed-in app (P5.11). See the component. */}
          <LiveNotifications />
        </>
      ) : (
        <PageLoading />
      )}
    </div>
  );
}
