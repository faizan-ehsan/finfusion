'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import {
  ArrowRight,
  BadgeCheck,
  Banknote,
  CreditCard,
  Gift,
  Info,
  MapPin,
  PiggyBank,
  Receipt,
  ShieldCheck,
  Store,
  UserCircle2,
} from 'lucide-react';
import { Logo } from '@/components/ui/logo';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/stores/auth';
import { useT, type MessageKey } from '@/lib/i18n';

const EASE = [0.16, 1, 0.3, 1] as const;

const VALUES: Array<{ icon: typeof ShieldCheck; title: MessageKey; body: MessageKey }> = [
  { icon: UserCircle2, title: 'l.value.identity', body: 'l.value.identityBody' },
  { icon: ShieldCheck, title: 'l.value.security', body: 'l.value.securityBody' },
  { icon: MapPin, title: 'l.value.local', body: 'l.value.localBody' },
];

const PRODUCTS: Array<{ icon: typeof ShieldCheck; title: MessageKey; body: MessageKey }> = [
  { icon: Banknote, title: 'l.prod.payments', body: 'l.prod.paymentsBody' },
  { icon: Receipt, title: 'l.prod.bills', body: 'l.prod.billsBody' },
  { icon: CreditCard, title: 'l.prod.cards', body: 'l.prod.cardsBody' },
  { icon: PiggyBank, title: 'l.prod.savings', body: 'l.prod.savingsBody' },
  { icon: Store, title: 'l.prod.merchant', body: 'l.prod.merchantBody' },
  { icon: Gift, title: 'l.prod.grow', body: 'l.prod.growBody' },
];

/**
 * Landing #1 — the public home page, the M00 shell the marketing site grows
 * from: hero, value props, product highlights, the business and agent ways
 * in, and the sandbox notice, in English and Urdu, light and dark.
 *
 * Until the Phase 0–7 audit `/` was a redirect to `/login`, so the first thing
 * anyone saw of FinFusion was a password box. A visitor who is already signed
 * in is offered the app instead of sign-up.
 */
export function Landing() {
  const t = useT();
  const { authenticated, hydrated, hydrate } = useAuth();
  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  return (
    <div className="min-h-[calc(100vh-30px)] bg-bg text-text">
      <header className="sticky top-0 z-20 border-b border-border/60 bg-bg/80 backdrop-blur">
        <nav aria-label="FinFusion" className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3">
          <Link href="/" aria-label="FinFusion">
            <Logo />
          </Link>
          <div className="hidden items-center gap-5 text-sm text-muted md:flex">
            <a href="#products" className="hover:text-text">{t('l.nav.personal')}</a>
            <a href="#business" className="hover:text-text">{t('l.nav.business')}</a>
            <a href="#agents" className="hover:text-text">{t('l.nav.agents')}</a>
            <a href="#why" className="hover:text-text">{t('l.nav.security')}</a>
          </div>
          <div className="flex items-center gap-2">
            <LanguageToggle />
            <ThemeToggle />
            {hydrated && authenticated ? (
              <Link href="/home">
                <Button size="sm">{t('l.nav.openApp')}</Button>
              </Link>
            ) : (
              <>
                <Link href="/login" className="hidden text-sm font-medium text-text hover:underline sm:inline">
                  {t('l.nav.signIn')}
                </Link>
                <Link href="/signup">
                  <Button size="sm">{t('l.nav.start')}</Button>
                </Link>
              </>
            )}
          </div>
        </nav>
      </header>

      <main>
        <section className="relative overflow-hidden">
          <div className="bg-hero absolute inset-0 opacity-70" aria-hidden />
          <div className="relative mx-auto grid max-w-6xl gap-10 px-4 py-16 md:grid-cols-[1.2fr_1fr] md:py-24">
            <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: EASE }}>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
                <BadgeCheck className="h-3.5 w-3.5" aria-hidden /> {t('l.hero.eyebrow')}
              </span>
              <h1 className="mt-5 font-display text-4xl font-extrabold leading-[1.05] tracking-tight sm:text-5xl md:text-6xl">
                {t('l.hero.title1')}
                <br />
                <span className="bg-gradient-to-r from-indigo-500 via-violet-500 to-amber-500 bg-clip-text text-transparent">
                  {t('l.hero.title2')}
                </span>
              </h1>
              <p className="mt-5 max-w-xl text-lg text-muted">{t('l.hero.body')}</p>
              <div className="mt-8 flex flex-wrap items-center gap-3">
                <Link href={hydrated && authenticated ? '/home' : '/signup'}>
                  <Button size="lg">
                    {hydrated && authenticated ? t('l.nav.openApp') : t('l.hero.cta')}
                    <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                  </Button>
                </Link>
                {!(hydrated && authenticated) && (
                  <Link href="/login">
                    <Button size="lg" variant="outline">
                      {t('l.hero.secondary')}
                    </Button>
                  </Link>
                )}
              </div>
            </motion.div>

            <motion.aside
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.7, ease: EASE, delay: 0.1 }}
              className="self-center rounded-2xl border border-warning/40 bg-surface/80 p-6 shadow-e2 backdrop-blur"
              aria-labelledby="demo-h"
            >
              <h2 id="demo-h" className="flex items-center gap-2 font-semibold text-text">
                <Info className="h-5 w-5 text-warning" aria-hidden /> {t('l.demo.title')}
              </h2>
              <p className="mt-2 text-sm text-muted">{t('l.demo.body')}</p>
            </motion.aside>
          </div>
        </section>

        <section id="why" className="mx-auto max-w-6xl px-4 py-16" aria-labelledby="why-h">
          <h2 id="why-h" className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
            {t('l.value.title')}
          </h2>
          <div className="mt-8 grid gap-4 md:grid-cols-3">
            {VALUES.map((v) => (
              <div key={v.title} className="rounded-xl border border-border bg-surface p-6">
                <v.icon className="h-6 w-6 text-primary" aria-hidden />
                <h3 className="mt-3 font-semibold text-text">{t(v.title)}</h3>
                <p className="mt-1 text-sm text-muted">{t(v.body)}</p>
              </div>
            ))}
          </div>
        </section>

        <section id="products" className="border-y border-border bg-surface/40" aria-labelledby="prod-h">
          <div className="mx-auto max-w-6xl px-4 py-16">
            <h2 id="prod-h" className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
              {t('l.prod.title')}
            </h2>
            <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {PRODUCTS.map((p) => (
                <div key={p.title} className="rounded-xl border border-border bg-surface p-6 transition-shadow hover:shadow-e2">
                  <span className="grid h-11 w-11 place-items-center rounded-lg bg-primary/10 text-primary">
                    <p.icon className="h-5 w-5" aria-hidden />
                  </span>
                  <h3 className="mt-4 font-semibold text-text">{t(p.title)}</h3>
                  <p className="mt-1 text-sm text-muted">{t(p.body)}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="mx-auto grid max-w-6xl gap-4 px-4 py-16 md:grid-cols-2">
          <div id="business" className="rounded-2xl bg-gradient-brand p-8 text-white">
            <h2 className="font-display text-2xl font-bold">{t('l.biz.title')}</h2>
            <p className="mt-2 text-white/85">{t('l.biz.body')}</p>
            <Link href="/m" className="mt-6 inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-indigo-700">
              {t('l.biz.cta')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
            </Link>
          </div>
          <div id="agents" className="rounded-2xl border border-border bg-surface p-8">
            <h2 className="font-display text-2xl font-bold text-text">{t('l.agent.title')}</h2>
            <p className="mt-2 text-muted">{t('l.agent.body')}</p>
            <Link href="/a/onboarding" className="mt-6 inline-flex items-center gap-2 text-sm font-semibold text-primary hover:underline">
              {t('l.agent.cta')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
            </Link>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-8 text-sm text-muted sm:flex-row sm:items-center sm:justify-between">
          <p>© 2026 {t('l.footer.rights')}</p>
          <div className="flex flex-wrap gap-4">
            <Link href="/m" className="hover:text-text">{t('l.footer.merchant')}</Link>
            <Link href="/a" className="hover:text-text">{t('l.footer.agent')}</Link>
            <Link href="/admin/login" className="hover:text-text">{t('l.footer.console')}</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
