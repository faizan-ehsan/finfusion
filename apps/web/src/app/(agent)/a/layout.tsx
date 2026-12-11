'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/stores/auth';
import { PageLoading } from '@/components/ui/page-loading';
import { LiveNotifications } from '@/components/app/live-notifications';
import { AgentContext, AgentShell } from '@/components/growth/agent-shell';
import { ApiErrorNotice } from '@/components/growth/ui';
import { agentsApi } from '@/lib/growth-api';

/**
 * The agent portal's gate (`/a`, ADR-019 §5): a signed-in FinFusion user with
 * an approved (or suspended) agent account. Anyone else sees only the
 * application — the one page that makes sense before an agent exists.
 */
export default function AgentLayout({ children }: { children: React.ReactNode }) {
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

  const me = useQuery({
    queryKey: ['agent-me'],
    queryFn: () => agentsApi.me(),
    enabled: hydrated && authenticated,
  });
  const agent = me.data?.agent ?? null;
  const operating = agent?.status === 'approved' || agent?.status === 'suspended';
  const onboarding = pathname === '/a/onboarding';

  useEffect(() => {
    if (me.isSuccess && !operating && !onboarding) router.replace('/a/onboarding');
  }, [me.isSuccess, operating, onboarding, router]);

  if (!hydrated || !authenticated || me.isLoading) return <PageLoading />;
  const ctx = { agent, refresh: () => void me.refetch() };
  if (me.error) {
    return (
      <AgentShell bare>
        <div className="mx-auto max-w-lg">
          <ApiErrorNotice error={me.error} onRetry={() => void me.refetch()} />
        </div>
      </AgentShell>
    );
  }
  return (
    <AgentContext.Provider value={ctx}>
      {operating ? (
        <AgentShell>{children}</AgentShell>
      ) : (
        <AgentShell bare>{onboarding ? children : <PageLoading />}</AgentShell>
      )}
      <LiveNotifications />
    </AgentContext.Provider>
  );
}
