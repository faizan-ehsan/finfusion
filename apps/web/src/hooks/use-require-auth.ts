'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/stores/auth';

/**
 * Ensures the user is authenticated; hydrates the session and redirects to
 * /login if not — carrying where they were going as `?next=`, so signing in
 * lands them back on the page they asked for rather than on home. The login
 * page runs `next` through `safeNextPath`, so this cannot be used to bounce a
 * user to another origin.
 */
export function useRequireAuth() {
  const router = useRouter();
  const { authenticated, hydrated, hydrate } = useAuth();
  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);
  useEffect(() => {
    if (hydrated && !authenticated) {
      const here = typeof window === 'undefined' ? '' : `${window.location.pathname}${window.location.search}`;
      router.replace(here && here !== '/' ? `/login?next=${encodeURIComponent(here)}` : '/login');
    }
  }, [hydrated, authenticated, router]);
  return { ready: hydrated && authenticated };
}
