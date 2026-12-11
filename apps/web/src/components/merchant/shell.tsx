'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useTheme } from 'next-themes';
import {
  ArrowLeftRight,
  Banknote,
  Bell,
  Building2,
  Check,
  ChevronDown,
  Code2,
  CreditCard,
  FileText,
  Home,
  Landmark,
  Menu,
  Moon,
  Plus,
  Repeat,
  Scale,
  Settings,
  ShieldAlert,
  Store,
  Sun,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type Permission } from '@/lib/merchant-api';
import { Logo } from '@/components/ui/logo';
import { LanguageToggle } from '@/components/ui/language-toggle';

/**
 * The merchant portal's chrome (ADR-016): the left navigation the screens doc
 * names — Home, Payments, Checkout, Invoicing, Subscriptions, Settlements,
 * Disputes, Developers, Customers, Settings — and a top bar with the business
 * switcher, the test/live switch, alerts, language and theme.
 *
 * What a role cannot use is not shown. That is a courtesy — every route still
 * checks the permission server-side — but a cashier offered "API keys" learns
 * only that the portal is cluttered.
 */

interface NavLink {
  href: string;
  label: MessageKey;
  perm: Permission;
}

interface NavGroup {
  id: string;
  label: MessageKey;
  icon: LucideIcon;
  links: NavLink[];
}

const NAV: NavGroup[] = [
  { id: 'home', label: 'm.nav.home', icon: Home, links: [{ href: '/m', label: 'm.nav.home', perm: 'merchant:read' }] },
  {
    id: 'payments',
    label: 'm.nav.payments',
    icon: CreditCard,
    links: [
      { href: '/m/payments', label: 'm.nav.paymentsList', perm: 'payments:read' },
      { href: '/m/orders', label: 'm.nav.orders', perm: 'payments:read' },
      { href: '/m/refunds', label: 'm.nav.refunds', perm: 'payments:read' },
    ],
  },
  {
    id: 'checkout',
    label: 'm.nav.checkout',
    icon: Store,
    links: [
      { href: '/m/checkout', label: 'm.nav.checkoutConfig', perm: 'merchant:read' },
      { href: '/m/checkout/buttons', label: 'm.nav.buttons', perm: 'merchant:read' },
      { href: '/m/checkout/links', label: 'm.nav.links', perm: 'merchant:read' },
      { href: '/m/pos', label: 'm.nav.pos', perm: 'pos:operate' },
      { href: '/m/pos/history', label: 'm.nav.posHistory', perm: 'payments:read' },
    ],
  },
  {
    id: 'invoicing',
    label: 'm.nav.invoicing',
    icon: FileText,
    links: [
      { href: '/m/invoices', label: 'm.nav.invoices', perm: 'invoices:read' },
      { href: '/m/invoices/templates', label: 'm.nav.templates', perm: 'invoices:read' },
    ],
  },
  {
    id: 'subscriptions',
    label: 'm.nav.subscriptions',
    icon: Repeat,
    links: [
      { href: '/m/plans', label: 'm.nav.plans', perm: 'subscriptions:read' },
      { href: '/m/subscriptions', label: 'm.nav.subscribers', perm: 'subscriptions:read' },
      { href: '/m/subscriptions/dunning', label: 'm.nav.dunning', perm: 'subscriptions:read' },
    ],
  },
  {
    id: 'settlements',
    label: 'm.nav.settlements',
    icon: Landmark,
    links: [
      { href: '/m/balance', label: 'm.nav.balance', perm: 'finance:read' },
      { href: '/m/settlements', label: 'm.nav.settlementRuns', perm: 'finance:read' },
      { href: '/m/statements', label: 'm.nav.statements', perm: 'finance:read' },
    ],
  },
  { id: 'disputes', label: 'm.nav.disputes', icon: ShieldAlert, links: [{ href: '/m/disputes', label: 'm.nav.disputes', perm: 'disputes:read' }] },
  {
    id: 'developers',
    label: 'm.nav.developers',
    icon: Code2,
    links: [
      { href: '/m/developers/keys', label: 'm.nav.apiKeys', perm: 'developers:manage' },
      { href: '/m/developers/webhooks', label: 'm.nav.webhooks', perm: 'developers:manage' },
      { href: '/m/developers/docs', label: 'm.nav.docs', perm: 'merchant:read' },
      { href: '/m/developers/sandbox', label: 'm.nav.sandbox', perm: 'developers:manage' },
    ],
  },
  { id: 'customers', label: 'm.nav.customers', icon: Users, links: [{ href: '/m/customers', label: 'm.nav.customers', perm: 'customers:read' }] },
  {
    id: 'settings',
    label: 'm.nav.settings',
    icon: Settings,
    links: [
      { href: '/m/settings/business', label: 'm.nav.business', perm: 'merchant:read' },
      { href: '/m/team', label: 'm.nav.team', perm: 'merchant:read' },
      { href: '/m/onboard', label: 'm.nav.verification', perm: 'merchant:read' },
      { href: '/m/settings/security', label: 'm.nav.security', perm: 'merchant:read' },
      { href: '/m/settings/notifications', label: 'm.nav.alerts', perm: 'merchant:read' },
    ],
  },
];

/** The link a path belongs to: the longest href that is the path or a parent of it. */
function activeHref(pathname: string, hrefs: string[]): string | null {
  let best: string | null = null;
  for (const h of hrefs) {
    if (pathname === h || (h !== '/m' && pathname.startsWith(`${h}/`))) {
      if (!best || h.length > best.length) best = h;
    }
  }
  return best;
}

function Sidebar({ onNavigate }: { onNavigate: () => void }) {
  const t = useT();
  const pathname = usePathname();
  const { can } = useM();
  const groups = useMemo(() => NAV.map((g) => ({ ...g, links: g.links.filter((l) => can(l.perm)) })).filter((g) => g.links.length > 0), [can]);
  const active = activeHref(pathname, groups.flatMap((g) => g.links.map((l) => l.href)));
  const activeGroup = groups.find((g) => g.links.some((l) => l.href === active))?.id ?? null;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (activeGroup) setOpen((o) => ({ ...o, [activeGroup]: true }));
  }, [activeGroup]);

  return (
    <nav aria-label={t('m.nav.label')} className="flex-1 space-y-0.5 overflow-y-auto px-3 py-2">
      {groups.map((g) => {
        const Icon = g.icon;
        const single = g.links.length === 1 && (g.id === 'home' || g.id === 'disputes' || g.id === 'customers');
        if (single) {
          const link = g.links[0];
          const on = active === link.href;
          return (
            <Link
              key={g.id}
              href={link.href}
              onClick={onNavigate}
              aria-current={on ? 'page' : undefined}
              className={cn(
                'flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                on ? 'bg-primary/10 text-primary' : 'text-muted hover:bg-surface-2 hover:text-text',
              )}
            >
              <Icon className="h-5 w-5 shrink-0" aria-hidden />
              {t(g.label)}
            </Link>
          );
        }
        const expanded = open[g.id] ?? false;
        const panelId = `nav-${g.id}`;
        return (
          <div key={g.id}>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setOpen((o) => ({ ...o, [g.id]: !expanded }))}
              className={cn(
                'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                activeGroup === g.id ? 'text-text' : 'text-muted hover:bg-surface-2 hover:text-text',
              )}
            >
              <Icon className="h-5 w-5 shrink-0" aria-hidden />
              <span className="flex-1 text-start">{t(g.label)}</span>
              <ChevronDown className={cn('h-4 w-4 transition-transform', expanded && 'rotate-180')} aria-hidden />
            </button>
            {expanded && (
              <ul id={panelId} className="mb-1 ms-5 space-y-0.5 border-s border-border ps-3">
                {g.links.map((l) => {
                  const on = active === l.href;
                  return (
                    <li key={l.href}>
                      <Link
                        href={l.href}
                        onClick={onNavigate}
                        aria-current={on ? 'page' : undefined}
                        className={cn(
                          'block rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                          on ? 'bg-primary/10 font-semibold text-primary' : 'text-muted hover:bg-surface-2 hover:text-text',
                        )}
                      >
                        {t(l.label)}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </nav>
  );
}

function BusinessSwitcher() {
  const t = useT();
  const { businesses, merchant, id, switchTo } = useM();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  if (!merchant) return null;
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        aria-label={t('m.switcher.aria', { name: merchant.displayName })}
        onClick={() => setOpen((o) => !o)}
        className="flex max-w-[16rem] items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-start text-sm transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-xs font-bold text-white" style={{ backgroundColor: merchant.brandColor }} aria-hidden>
          {merchant.displayName.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0">
          <span className="block truncate font-semibold">
            <bdi>{merchant.displayName}</bdi>
          </span>
          <span className="block truncate text-xs text-muted">{t(`m.role.${merchant.role}` as MessageKey)}</span>
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-muted" aria-hidden />
      </button>
      {open && (
        <div className="absolute start-0 z-40 mt-2 w-72 rounded-xl border border-border bg-surface p-1.5 shadow-e2">
          <p className="px-2.5 py-1.5 text-xs font-medium uppercase tracking-wider text-muted">{t('m.switcher.title')}</p>
          <ul>
            {businesses.map((b) => (
              <li key={b.id}>
                <button
                  type="button"
                  aria-current={b.id === id ? 'true' : undefined}
                  onClick={() => {
                    switchTo(b.id);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-sm hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded text-[0.7rem] font-bold text-white" style={{ backgroundColor: b.brandColor }} aria-hidden>
                    {b.displayName.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      <bdi>{b.displayName}</bdi>
                    </span>
                    <span className="block truncate text-xs text-muted">
                      {t(`m.role.${b.role}` as MessageKey)} · {b.liveEnabled ? t('m.switcher.live') : t('m.switcher.testOnly')}
                    </span>
                  </span>
                  {b.id === id && <Check className="h-4 w-4 text-primary" aria-hidden />}
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-1 border-t border-border pt-1">
            <Link href="/m/onboard?new=1" onClick={() => setOpen(false)} className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-primary hover:bg-surface-2">
              <Plus className="h-4 w-4" aria-hidden />
              {t('m.switcher.add')}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Test or live. A switch labelled "Test data", so the state is read the same
 * way whichever language the label is in: on means test. Live is offered only
 * once the business is verified; until then the switch is held on, and says why.
 */
function ModeSwitch() {
  const t = useT();
  const { merchant, mode, setMode } = useM();
  if (!merchant) return null;
  const canLive = merchant.liveEnabled;
  return (
    <div className="flex items-center gap-2">
      <span id="mode-label" className={cn('text-sm font-medium', mode === 'test' ? 'text-warning' : 'text-muted')}>
        {t('m.mode.testData')}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={mode === 'test'}
        aria-labelledby="mode-label"
        aria-describedby={canLive ? undefined : 'mode-hint'}
        disabled={!canLive}
        onClick={() => setMode(mode === 'test' ? 'live' : 'test')}
        className={cn(
          'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60',
          mode === 'test' ? 'bg-warning' : 'bg-success',
        )}
      >
        <span className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transition-transform', mode === 'test' ? 'translate-x-5 rtl:-translate-x-5' : 'translate-x-0')} />
      </button>
      {!canLive && (
        <span id="mode-hint" className="sr-only">
          {t('m.mode.liveLocked')}
        </span>
      )}
    </div>
  );
}

function AlertsBell() {
  const t = useT();
  const q = useQuery({ queryKey: ['m-notifications'], queryFn: () => merchantApi.notifications(), refetchInterval: 60_000 });
  const unread = (q.data?.data ?? []).filter((n) => n.category === 'business' && !n.read).length;
  return (
    <Link
      href="/m/notifications"
      aria-label={unread > 0 ? t('m.alerts.ariaUnread', { count: unread }) : t('m.alerts.aria')}
      className="relative grid h-10 w-10 place-items-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <Bell className="h-5 w-5" aria-hidden />
      {unread > 0 && (
        <span className="absolute end-1.5 top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-danger px-1 text-[0.6rem] font-bold text-white" aria-hidden>
          {unread > 9 ? '9+' : unread}
        </span>
      )}
    </Link>
  );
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
      aria-label={dark ? t('m.theme.toLight') : t('m.theme.toDark')}
      className="grid h-10 w-10 place-items-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      {dark ? <Sun className="h-5 w-5" aria-hidden /> : <Moon className="h-5 w-5" aria-hidden />}
    </button>
  );
}

export function MerchantShell({ children, bare = false }: { children: ReactNode; bare?: boolean }) {
  const t = useT();
  const pathname = usePathname();
  const { merchant, mode } = useM();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]);

  return (
    <div className="flex min-h-screen bg-bg text-text">
      <a href="#portal-main" className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow-e2">
        {t('m.skip')}
      </a>
      {!bare && (
        <>
          <aside
            className={cn(
              'fixed inset-y-0 start-0 z-40 flex w-64 flex-col border-e border-border bg-surface transition-transform duration-300 lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 lg:rtl:translate-x-0 print:hidden',
              // Off-screen towards the start edge: the left in English, the right in Urdu.
              open ? 'translate-x-0' : '-translate-x-full rtl:translate-x-full',
            )}
            aria-label={t('m.nav.label')}
          >
            <div className="flex items-center justify-between px-5 py-4">
              <Link href="/m" className="flex items-center gap-2">
                <Logo />
                <span className="rounded-md bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">{t('m.brand')}</span>
              </Link>
              <button type="button" className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden" onClick={() => setOpen(false)} aria-label={t('m.nav.close')}>
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>
            <Sidebar onNavigate={() => setOpen(false)} />
            <div className="border-t border-border px-3 py-3">
              <Link href="/home" className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-muted hover:bg-surface-2 hover:text-text">
                <ArrowLeftRight className="h-4 w-4" aria-hidden />
                {t('m.nav.personal')}
              </Link>
            </div>
          </aside>
          {open && <button type="button" className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={() => setOpen(false)} aria-label={t('m.nav.close')} />}
        </>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 border-b border-border bg-surface/85 backdrop-blur print:static print:border-0 print:bg-transparent">
          {/* The toolbar is chrome; the test-mode banner below it prints, so a test receipt says so on paper. */}
          <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 lg:px-8 print:hidden">
            {!bare && (
              <button type="button" className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden" onClick={() => setOpen(true)} aria-label={t('m.nav.open')} aria-expanded={open}>
                <Menu className="h-5 w-5" aria-hidden />
              </button>
            )}
            {bare && (
              <Link href="/m" className="me-2 flex items-center gap-2">
                <Logo />
                <span className="rounded-md bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">{t('m.brand')}</span>
              </Link>
            )}
            <BusinessSwitcher />
            <div className="ms-auto flex items-center gap-1 sm:gap-2">
              <ModeSwitch />
              {merchant && <AlertsBell />}
              <LanguageToggle className="hidden sm:inline-flex" />
              <ThemeSwitch />
            </div>
          </div>
          {merchant && mode === 'test' && (
            <div className="flex items-center justify-center gap-2 bg-warning/15 px-4 py-1 text-center text-xs font-medium text-warning" role="note">
              <Scale className="h-3.5 w-3.5" aria-hidden />
              {t('m.mode.banner')}
            </div>
          )}
          {merchant && merchant.status === 'suspended' && (
            <div className="bg-danger/12 px-4 py-1 text-center text-xs font-semibold text-danger" role="alert">
              {t('m.suspended')}
            </div>
          )}
        </header>
        <main id="portal-main" tabIndex={-1} className="min-w-0 flex-1 px-4 py-6 outline-none lg:px-8 lg:py-8 print:p-0">
          {children}
        </main>
        <footer className="flex items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-muted lg:px-8 print:hidden">
          <span className="flex items-center gap-1.5">
            <Building2 className="h-3.5 w-3.5" aria-hidden />
            {t('m.footer')}
          </span>
          <LanguageToggle className="sm:hidden" />
          <span className="hidden items-center gap-1.5 sm:flex">
            <Banknote className="h-3.5 w-3.5" aria-hidden />
            {t('m.sandbox')}
          </span>
        </footer>
      </div>
    </div>
  );
}
