'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  ShieldCheck,
  UserCircle,
  MonitorSmartphone,
  BadgeCheck,
  LogOut,
  Wallet as WalletIcon,
  ArrowUpDown,
  HandCoins,
  Landmark,
  Link2,
  CalendarClock,
  CreditCard,
  FileText,
  Smartphone,
  Globe2,
  Layers,
  PiggyBank,
  PieChart,
  Heart,
  Ticket,
  Store,
  Repeat,
  ShieldAlert,
  Gift,
  Users,
  Banknote,
  FileCheck2,
  type LucideIcon,
} from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { Logo } from '@/components/ui/logo';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/stores/auth';
import { useWallets } from '@/lib/money';

/**
 * The signed-in app's only hub. Every feature has to appear here or a user
 * cannot get to it.
 *
 * ## Why the M04 block exists
 *
 * It was missing. Bills, top-up, donations, vouchers, remittance, payouts,
 * savings and insights all shipped in Phase 4 — screens built, endpoints live,
 * 44/44 green in `verify-web-screens.mjs`, 13/13 rendering clean in
 * `e2e/screens.spec.ts` — and not one of them was linked from anywhere. The
 * only `href`s pointing at them in the whole app came from *inside* those same
 * features (`/bills` → `/bills/autopay`). They were reachable exclusively by
 * typing the URL.
 *
 * This is the web restatement of the P4.11 mobile finding, and it survived for
 * the same reason: the gate proved the endpoints answer, which is not the same
 * claim as "a user can get to the screen that calls them". Playwright caught it
 * on the first run that asked the question, because a browser is the only thing
 * that can.
 *
 * Ordered by how often someone would actually want them, not by build order.
 */
const CARDS: Array<{ href: string; icon: LucideIcon; key: string }> = [
  { href: '/wallets', icon: WalletIcon, key: 'wallets' },
  { href: '/cards', icon: CreditCard, key: 'cards' },
  { href: '/bills', icon: FileText, key: 'bills' },
  { href: '/topup', icon: Smartphone, key: 'topup' },
  { href: '/remit', icon: Globe2, key: 'remit' },
  { href: '/savings', icon: PiggyBank, key: 'savings' },
  { href: '/insights', icon: PieChart, key: 'insights' },
  { href: '/convert', icon: ArrowUpDown, key: 'convert' },
  { href: '/request', icon: HandCoins, key: 'request' },
  { href: '/transfer/bank', icon: Landmark, key: 'bank' },
  { href: '/payouts', icon: Layers, key: 'payouts' },
  { href: '/donations', icon: Heart, key: 'donations' },
  { href: '/vouchers', icon: Ticket, key: 'vouchers' },
  { href: '/links', icon: Link2, key: 'links' },
  { href: '/scheduled', icon: CalendarClock, key: 'scheduled' },
  { href: '/kyc', icon: BadgeCheck, key: 'kyc' },
  { href: '/settings/security', icon: ShieldCheck, key: 'security' },
  { href: '/settings/devices', icon: MonitorSmartphone, key: 'devices' },
  { href: '/settings/subscriptions', icon: Repeat, key: 'subscriptions' },
  { href: '/disputes', icon: ShieldAlert, key: 'disputes' },
  { href: '/settings/businesses', icon: Store, key: 'businesses' },
  { href: '/settings/profile', icon: UserCircle, key: 'profile' },
];

/** M07 (P7.6): the growth features, one tap from home. */
const GROW: Array<{ href: string; icon: LucideIcon; key: string }> = [
  { href: '/rewards', icon: Gift, key: 'rewards' },
  { href: '/referrals', icon: Users, key: 'referrals' },
  { href: '/loans', icon: Banknote, key: 'loans' },
  { href: '/statements', icon: FileCheck2, key: 'statements' },
  { href: '/a', icon: Store, key: 'agent' },
];

export default function HomePage() {
  const t = useT();
  const router = useRouter();
  const { authenticated, hydrated, hydrate, logout } = useAuth();
  const { netWorthUsd } = useWallets();

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  useEffect(() => {
    if (hydrated && !authenticated) router.replace('/login');
  }, [hydrated, authenticated, router]);

  if (!hydrated || !authenticated) {
    return (
      <div className="grid min-h-[60vh] place-items-center text-muted">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-primary" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <header className="flex items-center justify-between">
        <Logo />
        <div className="flex items-center gap-2">
          <LanguageToggle />
          <ThemeToggle />
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              await logout();
              router.replace('/login');
            }}
          >
            <LogOut className="h-4 w-4" aria-hidden /> {t('g.home.logout')}
          </Button>
        </div>
      </header>

      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.45 }}
        className="mt-10"
      >
        <h1 className="font-display text-3xl font-extrabold tracking-tight">
          <span className="text-gradient">{t('g.home.welcome')}</span>
        </h1>
        <p className="mt-2 text-muted">{t('g.home.intro')}</p>
      </motion.div>

      {/* Balance hero */}
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, delay: 0.05 }}
        className="mt-8 rounded-xl bg-gradient-brand p-6 text-white shadow-glow"
      >
        <div className="flex items-center justify-between">
          <span className="text-sm text-white/80">{t('g.home.total')}</span>
          <span className="rounded-full bg-gradient-gold px-2.5 py-0.5 text-[10px] font-extrabold tracking-wider text-accent-fg">
            {t('g.home.sandbox')}
          </span>
        </div>
        <p className="mt-1 font-display text-4xl font-extrabold tracking-tight">
          {netWorthUsd === null ? '…' : `$${netWorthUsd}`}
        </p>
        <div className="mt-4 grid max-w-md grid-cols-3 gap-2.5">
          {/* The three things people open a payments app to do. Wallets and
              Convert moved into the cards below — sending, receiving and
              checking history is what the hero should offer. */}
          {[
            { label: t('g.home.send'), href: '/send' },
            { label: t('g.home.receive'), href: '/receive' },
            { label: t('g.home.activity'), href: '/activity' },
          ].map((a) => (
            <Link
              key={a.label}
              href={a.href}
              className="rounded-lg border border-white/20 bg-white/15 py-2 text-center text-xs font-semibold backdrop-blur transition hover:bg-white/25"
            >
              {a.label}
            </Link>
          ))}
        </div>
      </motion.div>

      <p className="mt-8 text-xs font-bold uppercase tracking-[0.12em] text-muted">
        {t('g.home.grow')}
      </p>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
        {GROW.map((c) => (
          <Link
            key={c.href}
            href={c.href}
            className="glass flex flex-col items-center gap-2 rounded-lg border border-border p-4 text-center transition-all hover:-translate-y-0.5 hover:shadow-e2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <span className="grid h-10 w-10 place-items-center rounded-lg bg-accent/15 text-accent">
              <c.icon className="h-5 w-5" aria-hidden />
            </span>
            <span className="text-sm font-semibold text-text">
              {t(`g.home.tile.${c.key}.title` as MessageKey)}
            </span>
            <span className="text-xs text-muted">
              {t(`g.home.tile.${c.key}.desc` as MessageKey)}
            </span>
          </Link>
        ))}
      </div>

      <p className="mt-8 text-xs font-bold uppercase tracking-[0.12em] text-muted">
        {t('g.home.getStarted')}
      </p>
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        {CARDS.map((c, i) => (
          <motion.div
            key={c.href}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: 0.05 * i }}
          >
            <Link
              href={c.href}
              className="glass group flex items-start gap-4 rounded-lg border border-border p-5 transition-all hover:-translate-y-0.5 hover:shadow-e2"
            >
              <span className="grid h-11 w-11 place-items-center rounded-lg bg-primary/10 text-primary">
                <c.icon className="h-5 w-5" aria-hidden />
              </span>
              <span>
                <span className="block font-medium text-text">
                  {t(`g.home.tile.${c.key}.title` as MessageKey)}
                </span>
                <span className="block text-sm text-muted">
                  {t(`g.home.tile.${c.key}.desc` as MessageKey)}
                </span>
              </span>
            </Link>
          </motion.div>
        ))}
      </div>
    </div>
  );
}
