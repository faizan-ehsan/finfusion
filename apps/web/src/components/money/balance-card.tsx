'use client';

/**
 * BalanceCard (M02 §3) — one wallet at a glance.
 *
 * Used on the wallets grid and reusable anywhere a balance needs showing
 * (M03 payments reuses it for the "pay from" picker). Held/pending are only
 * rendered when non-zero, so the common case stays uncluttered.
 */
import Link from 'next/link';
import { motion } from 'framer-motion';
import { cn } from '@/lib/cn';
import { fmt, type Wallet } from '@/lib/money';
import { useT } from '@/lib/i18n';

export interface BalanceCardProps {
  wallet: Wallet;
  /** Staggered entrance index. */
  index?: number;
  href?: string;
  /** Controls rendered in the top-right corner (star, close, …). */
  actions?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

export function BalanceCard({ wallet: w, index = 0, href, actions, compact, className }: BalanceCardProps) {
  const t = useT();
  const frac = w.type === 'crypto' ? 8 : 2;
  const held = Number(w.held);
  const pending = Number(w.pending);
  const closed = w.status === 'closed';

  const body = (
    <>
      <div className="flex items-center gap-3">
        <span
          className={cn(
            'grid place-items-center rounded-xl font-bold',
            compact ? 'h-9 w-9 text-sm' : 'h-10 w-10',
            closed ? 'bg-surface-2 text-muted' : 'bg-primary/10 text-primary',
          )}
        >
          {w.symbol.length <= 2 ? w.symbol : w.asset.slice(0, 2)}
        </span>
        <div className="min-w-0">
          <p className="font-semibold text-text">{w.asset}</p>
          <p className="truncate text-xs text-muted">{closed ? t('m.w.closed') : w.name}</p>
        </div>
      </div>
      <p
        className={cn(
          'mt-3 font-display font-extrabold tracking-tight text-text',
          compact ? 'text-lg' : 'text-2xl',
        )}
      >
        {fmt(w.available, frac)}
      </p>
      {(held > 0 || pending > 0) && (
        <p className="mt-0.5 text-xs text-muted">
          {held > 0 && <>{t('m.w.held', { amount: fmt(w.held, frac) })}</>}
          {held > 0 && pending > 0 && ' · '}
          {pending > 0 && <>{t('m.w.pending', { amount: fmt(w.pending, frac) })}</>}
        </p>
      )}
    </>
  );

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay: 0.04 * index }}
      className={className}
    >
      <div
        className={cn(
          'glass group relative rounded-lg border border-border transition-all',
          compact ? 'p-4' : 'p-5',
          closed ? 'border-dashed opacity-75' : 'hover:-translate-y-0.5 hover:shadow-e2',
        )}
      >
        {actions && <div className="absolute end-3 top-3 flex items-center gap-1">{actions}</div>}
        {href ? (
          <Link href={href} className="block">
            {body}
          </Link>
        ) : (
          body
        )}
      </div>
    </motion.div>
  );
}
