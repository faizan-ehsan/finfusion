'use client';

import { type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { ShieldCheck, Sparkles, Zap, ArrowUpRight, Wifi } from 'lucide-react';
import { Logo } from '@/components/ui/logo';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { useT } from '@/lib/i18n';

const EASE = [0.16, 1, 0.3, 1] as const;

/**
 * Split-screen auth layout: a cinematic animated brand panel (hidden on mobile)
 * beside the form card. Fully responsive; light/dark aware; reduced-motion safe.
 *
 * Carries the language switch as well as the theme one (Phase 0–7 audit): the
 * sign-in pages are where a person who reads only Urdu arrives first, and they
 * had no way to change the language before signing in.
 */
export function AuthShell({
  children,
  title,
  subtitle,
}: {
  children: ReactNode;
  title: string;
  subtitle?: string;
}) {
  const t = useT();
  return (
    <div className="grid min-h-[calc(100vh-30px)] lg:grid-cols-2">
      {/* Brand panel */}
      <div className="relative hidden overflow-hidden bg-[#0a0e1a] text-white lg:block">
        {/* Animated mesh background */}
        <div className="bg-hero absolute inset-0 opacity-90" />
        <Orb className="start-[-6rem] top-[-4rem] h-80 w-80 bg-primary/40" delay={0} />
        <Orb className="bottom-[-8rem] end-[-6rem] h-96 w-96 bg-violet/40" delay={1.2} />
        <Orb className="end-[20%] top-[30%] h-40 w-40 bg-accent/30" delay={0.6} />
        <div
          className="absolute inset-0 opacity-[0.15]"
          style={{
            backgroundImage:
              'linear-gradient(rgba(255,255,255,0.35) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.35) 1px, transparent 1px)',
            backgroundSize: '44px 44px',
            maskImage: 'radial-gradient(70% 60% at 50% 40%, black, transparent)',
          }}
        />

        <div className="relative z-10 flex h-full flex-col justify-between p-12">
          <div className="flex items-center gap-2">
            <Logo />
          </div>

          <div className="max-w-md space-y-8">
            <motion.h2
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.6, ease: EASE }}
              className="font-display text-[2.75rem] font-extrabold leading-[1.05] tracking-tight"
            >
              {t('a.shell.headline1')}
              <br />
              <span className="bg-gradient-to-r from-indigo-300 via-violet-300 to-amber-200 bg-clip-text text-transparent">
                {t('a.shell.headline2')}
              </span>
            </motion.h2>

            {/* Floating card mockup */}
            <motion.div
              dir="ltr"
              initial={{ opacity: 0, y: 24, rotate: -4 }}
              animate={{ opacity: 1, y: 0, rotate: -4 }}
              transition={{ duration: 0.7, ease: EASE, delay: 0.1 }}
              className="relative"
            >
              <motion.div
                animate={{ y: [0, -10, 0] }}
                transition={{ duration: 6, repeat: Infinity, ease: 'easeInOut' }}
                className="w-72 rounded-2xl bg-gradient-to-br from-indigo-500 via-violet-500 to-fuchsia-500 p-5 shadow-2xl ring-1 ring-white/20"
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold tracking-wide text-white/90">FinFusion</span>
                  <Wifi className="h-4 w-4 rotate-90 text-white/80" />
                </div>
                <div className="mt-6 h-7 w-11 rounded-md bg-gradient-to-br from-amber-200 to-amber-400" />
                <p className="mt-5 font-mono text-lg tracking-[0.2em] text-white/95">5241 •••• •••• 0717</p>
                <div className="mt-3 flex items-center justify-between text-xs text-white/70">
                  <span>F. USER</span>
                  <span>∞ SANDBOX</span>
                </div>
              </motion.div>
            </motion.div>

            <div className="space-y-3.5">
              {[
                // The second line used to promise "a full crypto exchange + Web3
                // wallet", which is Phase 9 and does not exist yet; it now names
                // what a person can actually use today.
                { icon: Zap, text: t('a.shell.point1') },
                { icon: Sparkles, text: t('a.shell.point2') },
                { icon: ShieldCheck, text: t('a.shell.point3') },
              ].map((f, i) => (
                <motion.div
                  key={f.text}
                  initial={{ opacity: 0, x: -14 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.45, delay: 0.25 + i * 0.1, ease: EASE }}
                  className="flex items-center gap-3"
                >
                  <span className="grid h-9 w-9 place-items-center rounded-xl bg-white/10 text-white ring-1 ring-white/15 backdrop-blur">
                    <f.icon className="h-4 w-4" />
                  </span>
                  <span className="text-sm text-white/85">{f.text}</span>
                </motion.div>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs text-white/50">
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
            {t('a.shell.sandbox')}
          </div>
        </div>
      </div>

      {/* Form panel */}
      <div className="relative flex flex-col">
        <div className="flex items-center justify-between p-4 lg:justify-end">
          <span className="lg:hidden">
            <Logo />
          </span>
          <div className="flex items-center gap-2">
            <LanguageToggle />
            <ThemeToggle />
          </div>
        </div>
        <div className="flex flex-1 items-center justify-center px-4 pb-12">
          <motion.div
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, ease: EASE }}
            className="w-full max-w-md"
          >
            <div className="mb-8 space-y-2">
              <h1 className="font-display text-[1.9rem] font-extrabold tracking-tight text-text">{title}</h1>
              {subtitle && <p className="text-[0.95rem] text-muted">{subtitle}</p>}
            </div>
            {children}
          </motion.div>
        </div>
      </div>
    </div>
  );
}

function Orb({ className, delay }: { className: string; delay: number }) {
  return (
    <motion.div
      aria-hidden
      className={`pointer-events-none absolute rounded-full blur-3xl ${className}`}
      animate={{ y: [0, 24, 0], x: [0, 12, 0], scale: [1, 1.08, 1] }}
      transition={{ duration: 9, repeat: Infinity, ease: 'easeInOut', delay }}
    />
  );
}
