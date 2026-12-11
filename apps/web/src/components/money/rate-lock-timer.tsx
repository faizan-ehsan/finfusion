'use client';

/**
 * RateLockTimer (M02 §3) — the 30-second quote countdown.
 *
 * Drives itself from the quote's absolute `expiresAt`, never from a tick count,
 * so a backgrounded tab or a slow frame can't leave the UI claiming a rate is
 * still locked after the server has expired it. Colour shifts to danger in the
 * last five seconds, and `onExpire` fires exactly once.
 */
import { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { Timer } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

export interface RateLockTimerProps {
  /** ISO timestamp from the quote response. */
  expiresAt: string;
  /** Total lock duration in seconds, for the progress bar denominator. */
  ttlSeconds: number;
  onExpire?: () => void;
  className?: string;
}

export function RateLockTimer({ expiresAt, ttlSeconds, onExpire, className }: RateLockTimerProps) {
  const tr = useT();
  const target = new Date(expiresAt).getTime();
  const [msLeft, setMsLeft] = useState(() => Math.max(0, target - Date.now()));
  const fired = useRef(false);

  useEffect(() => {
    fired.current = false;
    setMsLeft(Math.max(0, target - Date.now()));
    const t = setInterval(() => {
      const remaining = Math.max(0, target - Date.now());
      setMsLeft(remaining);
      if (remaining === 0 && !fired.current) {
        fired.current = true;
        onExpire?.();
      }
    }, 200); // sub-second so the last tick doesn't visibly stall on 1
    return () => clearInterval(t);
  }, [target, onExpire]);

  const secondsLeft = Math.ceil(msLeft / 1000);
  const pct = Math.max(0, Math.min(100, (msLeft / (ttlSeconds * 1000)) * 100));
  const urgent = secondsLeft <= 5;
  const expired = msLeft === 0;

  return (
    <div className={className}>
      <div className="flex items-center justify-between text-xs font-semibold">
        <span className="inline-flex items-center gap-1.5 text-muted">
          <Timer className="h-3.5 w-3.5" aria-hidden />
          {expired ? tr('m.lock.expired') : tr('m.lock.locked')}
        </span>
        <span
          aria-live="polite"
          className={cn('tabular-nums', urgent || expired ? 'text-danger' : 'text-primary')}
        >
          {expired ? tr('m.lock.newQuote') : <span dir="ltr">{secondsLeft}s</span>}
        </span>
      </div>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={ttlSeconds}
        aria-valuenow={secondsLeft}
        aria-label={tr('m.lock.aria')}
      >
        <motion.div
          className={cn('h-full rounded-full', urgent || expired ? 'bg-danger' : 'bg-gradient-brand')}
          animate={{ width: `${pct}%` }}
          transition={{ ease: 'linear', duration: 0.2 }}
        />
      </div>
    </div>
  );
}
