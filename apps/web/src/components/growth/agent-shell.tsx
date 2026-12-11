'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTheme } from 'next-themes';
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  BarChart3,
  Bell,
  Coins,
  HelpCircle,
  History,
  Home,
  Landmark,
  Menu,
  Moon,
  Network,
  Send,
  ShieldCheck,
  Store,
  Sun,
  UserCircle,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import type { AgentView } from '@/lib/growth-api';
import { Logo } from '@/components/ui/logo';
import { LanguageToggle } from '@/components/ui/language-toggle';

/** The signed-in person's agent account, for every page of the portal. */
export const AgentContext = createContext<{ agent: AgentView | null; refresh: () => void }>({
  agent: null,
  refresh: () => undefined,
});
export const useAgent = () => useContext(AgentContext);

interface NavItem {
  href: string;
  label: MessageKey;
  icon: LucideIcon;
  superOnly?: boolean;
}

/**
 * The agent portal's chrome (`/a`, ADR-019 §5) — the screens doc's bottom nav
 * (Home, Cash, Customers, Reports, Menu) as a sidebar on a wide screen and a
 * drawer on a phone, with the network pages only for a super-agent.
 */
const NAV: NavItem[] = [
  { href: '/a', label: 'g.agent.nav.home', icon: Home },
  { href: '/a/cash-in', label: 'g.agent.nav.cashIn', icon: ArrowDownToLine },
  { href: '/a/cash-out', label: 'g.agent.nav.cashOut', icon: ArrowUpFromLine },
  { href: '/a/float', label: 'g.agent.nav.float', icon: Wallet },
  { href: '/a/transactions', label: 'g.agent.nav.transactions', icon: History },
  { href: '/a/commissions', label: 'g.agent.nav.commissions', icon: Coins },
  { href: '/a/customers', label: 'g.agent.nav.customers', icon: Users },
  { href: '/a/settlement', label: 'g.agent.nav.settlement', icon: Landmark },
  { href: '/a/network', label: 'g.agent.nav.network', icon: Network, superOnly: true },
  { href: '/a/network/float', label: 'g.agent.nav.distribute', icon: Send, superOnly: true },
  { href: '/a/reports', label: 'g.agent.nav.reports', icon: BarChart3 },
  { href: '/a/profile', label: 'g.agent.nav.profile', icon: UserCircle },
  { href: '/a/security', label: 'g.agent.nav.security', icon: ShieldCheck },
  { href: '/a/notifications', label: 'g.agent.nav.notifications', icon: Bell },
  { href: '/a/help', label: 'g.agent.nav.help', icon: HelpCircle },
];

function active(pathname: string, href: string): boolean {
  if (href === '/a') return pathname === '/a';
  if (href === '/a/network') return pathname === '/a/network';
  return pathname === href || pathname.startsWith(`${href}/`);
}

function ThemeSwitch() {
  const t = useT();
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const dark = mounted && resolvedTheme === 'dark';
  return (
    <button
      type="button"
      onClick={() => setTheme(dark ? 'light' : 'dark')}
      aria-label={dark ? t('g.theme.toLight') : t('g.theme.toDark')}
      className="grid h-10 w-10 place-items-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      {dark ? <Sun className="h-5 w-5" aria-hidden /> : <Moon className="h-5 w-5" aria-hidden />}
    </button>
  );
}

export function AgentShell({ children, bare = false }: { children: ReactNode; bare?: boolean }) {
  const t = useT();
  const pathname = usePathname();
  const { agent } = useAgent();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]);
  const isSuper = agent?.kind === 'super_agent';
  const items = NAV.filter((n) => !n.superOnly || isSuper);

  return (
    <div className="flex min-h-screen bg-bg text-text">
      <a
        href="#agent-main"
        className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow-e2"
      >
        {t('g.skip')}
      </a>
      {!bare && (
        <>
          <aside
            className={cn(
              'fixed inset-y-0 start-0 z-40 flex w-64 flex-col border-e border-border bg-surface transition-transform duration-300 lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 lg:rtl:translate-x-0 print:hidden',
              open ? 'translate-x-0' : '-translate-x-full rtl:translate-x-full',
            )}
            aria-label={t('g.agent.nav.label')}
          >
            <div className="flex items-center justify-between px-5 py-4">
              <Link href="/a" className="flex items-center gap-2">
                <Logo />
                <span className="rounded-md bg-accent/15 px-2 py-0.5 text-xs font-semibold text-accent">
                  {t('g.agent.brand')}
                </span>
              </Link>
              <button
                type="button"
                className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden"
                onClick={() => setOpen(false)}
                aria-label={t('g.nav.close')}
              >
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>
            <nav
              aria-label={t('g.agent.nav.label')}
              className="flex-1 space-y-0.5 overflow-y-auto px-3 py-2"
            >
              {items.map((n) => {
                const on = active(pathname, n.href);
                const Icon = n.icon;
                return (
                  <Link
                    key={n.href}
                    href={n.href}
                    aria-current={on ? 'page' : undefined}
                    className={cn(
                      'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                      on
                        ? 'bg-primary/10 text-primary'
                        : 'text-muted hover:bg-surface-2 hover:text-text',
                    )}
                  >
                    <Icon className="h-5 w-5 shrink-0" aria-hidden />
                    {t(n.label)}
                  </Link>
                );
              })}
            </nav>
            <div className="border-t border-border px-3 py-3">
              <Link
                href="/home"
                className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-muted hover:bg-surface-2 hover:text-text"
              >
                <ArrowLeftRight className="h-4 w-4" aria-hidden />
                {t('g.agent.nav.personal')}
              </Link>
            </div>
          </aside>
          {open && (
            <button
              type="button"
              className="fixed inset-0 z-30 bg-black/40 lg:hidden"
              onClick={() => setOpen(false)}
              aria-label={t('g.nav.close')}
            />
          )}
        </>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 border-b border-border bg-surface/85 backdrop-blur print:hidden">
          <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 lg:px-8">
            {!bare && (
              <button
                type="button"
                className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden"
                onClick={() => setOpen(true)}
                aria-label={t('g.nav.open')}
                aria-expanded={open}
              >
                <Menu className="h-5 w-5" aria-hidden />
              </button>
            )}
            {(bare || !agent) && (
              <Link href="/a" className="me-2 flex items-center gap-2">
                <Logo />
                <span className="rounded-md bg-accent/15 px-2 py-0.5 text-xs font-semibold text-accent">
                  {t('g.agent.brand')}
                </span>
              </Link>
            )}
            {agent && (
              <span className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-sm">
                <Store className="h-4 w-4 shrink-0 text-muted" aria-hidden />
                <span className="truncate font-semibold">
                  <bdi>{agent.businessName ?? t('g.agent.untitled')}</bdi>
                </span>
                <bdi dir="ltr" className="font-mono text-xs text-muted">
                  {agent.agentCode}
                </bdi>
              </span>
            )}
            <div className="ms-auto flex items-center gap-1 sm:gap-2">
              <LanguageToggle className="hidden sm:inline-flex" />
              <ThemeSwitch />
            </div>
          </div>
          {agent?.status === 'suspended' && (
            <div
              className="bg-danger/12 px-4 py-1 text-center text-xs font-semibold text-danger"
              role="alert"
            >
              {t('g.agent.suspendedBanner')}
            </div>
          )}
        </header>
        <main
          id="agent-main"
          tabIndex={-1}
          className="min-w-0 flex-1 px-4 py-6 outline-none lg:px-8 lg:py-8"
        >
          {children}
        </main>
        <footer className="flex items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-muted lg:px-8 print:hidden">
          <span>{t('g.agent.footer')}</span>
          <LanguageToggle className="sm:hidden" />
        </footer>
      </div>
    </div>
  );
}
