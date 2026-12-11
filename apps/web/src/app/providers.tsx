'use client';

import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { LedgerLive } from '@/lib/ledger-stream';
import { DirectionProvider } from '@/lib/direction';

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, staleTime: 30_000, refetchOnWindowFocus: false } },
      }),
  );
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      <QueryClientProvider client={client}>
        <DirectionProvider>
          <LedgerLive />
          {children}
        </DirectionProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
