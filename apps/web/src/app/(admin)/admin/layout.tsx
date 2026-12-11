'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  LayoutDashboard,
  ShieldCheck,
  Building2,
  Users,
  Receipt,
  Settings,
  Menu,
  X,
  Lock,
  FileText,
  Layers,
  Gavel,
  Store,
  Megaphone,
  Gift,
  HandCoins,
} from 'lucide-react';
import { Logo } from '@/components/ui/logo';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { cn } from '@/lib/cn';
import { useAuth } from '@/stores/auth';
import { useT, type MessageKey } from '@/lib/i18n';
import { LanguageToggle } from '@/components/ui/language-toggle';

interface NavItem {
  href: string;
  label: MessageKey;
  icon: typeof LayoutDashboard;
  soon?: boolean;
}

const NAV: NavItem[] = [
  { href: '/admin', label: 'adm.nav.dashboard', icon: LayoutDashboard },
  { href: '/admin/kyc', label: 'adm.nav.kyc', icon: ShieldCheck },
  { href: '/admin/kyb', label: 'adm.nav.kyb', icon: Building2 },
  { href: '/admin/ledger', label: 'adm.nav.ledger', icon: Receipt },
  { href: '/admin/bills', label: 'adm.nav.billers', icon: FileText },
  { href: '/admin/payouts', label: 'adm.nav.payouts', icon: Layers },
  { href: '/admin/disputes', label: 'adm.nav.disputes', icon: Gavel },
  { href: '/admin/agents', label: 'g.adm.nav.agents', icon: Store },
  { href: '/admin/campaigns', label: 'g.adm.nav.campaigns', icon: Megaphone },
  { href: '/admin/rewards', label: 'g.adm.nav.rewards', icon: Gift },
  { href: '/admin/loans', label: 'g.adm.nav.loans', icon: HandCoins },
  { href: '/admin/users', label: 'adm.nav.users', icon: Users, soon: true },
  { href: '/admin/transactions', label: 'adm.nav.transactions', icon: Receipt, soon: true },
  { href: '/admin/settings', label: 'adm.nav.settings', icon: Settings, soon: true },
];

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const t = useT();
  const pathname = usePathname();
  const { authenticated, hydrated, hydrate } = useAuth();
  const [open, setOpen] = useState(false);
  const isLoginPage = pathname === '/admin/login';

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);
  useEffect(() => {
    // The operator sign-in, not the customer one, and back to the page asked
    // for (Phase 0–7 audit: this sent operators to the user app's /login).
    if (!isLoginPage && hydrated && !authenticated) {
      router.replace(`/admin/login?next=${encodeURIComponent(pathname || '/admin')}`);
    }
  }, [isLoginPage, hydrated, authenticated, router, pathname]);

  // The admin login page renders standalone (no shell, no auth guard).
  if (isLoginPage) return <div className="min-h-screen bg-bg text-text">{children}</div>;

  if (!hydrated || !authenticated) {
    return (
      <div className="grid min-h-screen place-items-center bg-bg" data-testid="admin-loading">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-primary" />
      </div>
    );
  }

  return (
    <div className="bg-hero flex min-h-screen bg-bg text-text">
      {/* Sidebar */}
      <aside
        className={cn(
          'fixed inset-y-0 start-0 z-40 flex w-64 flex-col border-e border-border bg-surface transition-transform duration-300 lg:static lg:translate-x-0',
          // Off-screen towards its own edge: left in English, right in Urdu.
          open ? 'translate-x-0' : '-translate-x-full rtl:translate-x-full',
        )}
      >
        <div className="flex items-center justify-between px-5 py-5">
          <div className="flex items-center gap-2">
            <Logo />
            <span className="rounded-md bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
              {t('adm.shell.badge')}
            </span>
          </div>
          <button
            className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden"
            onClick={() => setOpen(false)}
            aria-label={t('adm.shell.closeMenu')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-2" aria-label={t('adm.shell.nav')}>
          {NAV.map((item) => {
            const active = item.href === '/admin' ? pathname === item.href : pathname === item.href || pathname.startsWith(`${item.href}/`);
            const Icon = item.icon;
            if (item.soon) {
              return (
                <div
                  key={item.href}
                  className="flex items-center gap-3 rounded-md px-3 py-2.5 text-sm text-muted/60"
                  title={t('adm.shell.soon')}
                >
                  <Icon className="h-5 w-5" aria-hidden />
                  <span>{t(item.label)}</span>
                  <Lock className="ms-auto h-3.5 w-3.5" />
                </div>
              );
            }
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setOpen(false)}
                className={cn(
                  'relative flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium transition-colors',
                  active ? 'text-primary' : 'text-muted hover:bg-surface-2 hover:text-text',
                )}
              >
                {active && (
                  <motion.span
                    layoutId="admin-nav-active"
                    className="absolute inset-0 rounded-md bg-primary/10"
                    transition={{ type: 'spring', stiffness: 400, damping: 32 }}
                  />
                )}
                <Icon className="relative h-5 w-5" aria-hidden />
                <span className="relative">{t(item.label)}</span>
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center justify-between border-t border-border px-5 py-4">
          <span className="text-xs text-muted">{t('adm.shell.theme')}</span>
          <div className="flex items-center gap-2">
            <LanguageToggle />
            <ThemeToggle />
          </div>
        </div>
      </aside>

      {/* Overlay for mobile */}
      {open && (
        <button
          className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          onClick={() => setOpen(false)}
          aria-label={t('adm.shell.closeMenu')}
        />
      )}

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex items-center gap-3 border-b border-border bg-surface/80 px-4 py-3 backdrop-blur lg:px-8">
          <button
            className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden"
            onClick={() => setOpen(true)}
            aria-label={t('adm.shell.openMenu')}
          >
            <Menu className="h-5 w-5" />
          </button>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning">
            <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden /> {t('adm.shell.sandbox')}
          </span>
          <div className="ms-auto text-sm text-muted">{t('adm.shell.console')}</div>
        </header>
        <main className="min-w-0 flex-1 px-4 py-6 lg:px-8 lg:py-8">{children}</main>
      </div>
    </div>
  );
}
