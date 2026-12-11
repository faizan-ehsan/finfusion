'use client';

import { motion } from 'framer-motion';
import { Lock, Snowflake, Wifi } from 'lucide-react';
import { CARD_ART, expiryLabel, type Card } from '@/lib/cards';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/cn';

/**
 * The card itself.
 *
 * ## The face never receives a real number
 *
 * It shows `•••• •••• •••• 4242` always. Revealing the PAN is a separate,
 * step-up-gated action that renders into `RevealField` — so no screenshot, no
 * screen recording and no cached render tree can contain a card number.
 *
 * ## Aspect ratio, not fixed pixels
 *
 * `aspect-[1.586]` is the ISO/IEC 7810 ID-1 ratio — the shape of every physical
 * payment card. Fixing width and height would look right at one breakpoint and
 * wrong at the rest, and a card that is not card-shaped is the first thing
 * anyone notices.
 */
export function CardArt({
  card,
  size = 'md',
  className,
  onClick,
}: {
  card: Card;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  onClick?: () => void;
}) {
  const t = useT();
  const art = CARD_ART[card.artKey] ?? CARD_ART.graphite;
  const frozen = card.status === 'frozen';
  const dead = card.status === 'closed' || card.status === 'expired' || card.singleUseConsumed;

  const widths = { sm: 'w-56', md: 'w-full max-w-sm', lg: 'w-full max-w-md' } as const;

  const inner = (
    <>
      {/* A faint sheen, so the surface reads as a card rather than a rectangle. */}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-gradient-to-br from-white/20 via-transparent to-black/20"
      />

      <span aria-hidden className="relative flex items-start justify-between">
        <span className="font-display text-sm font-bold tracking-wide">FinFusion</span>
        <Wifi className="h-5 w-5 rotate-90 opacity-80" />
      </span>

      {/* The chip. Decorative, and the detail that makes it read as a card. */}
      <span
        aria-hidden
        className="relative mt-4 block h-8 w-11 rounded-md bg-gradient-to-br from-amber-200 to-amber-400 opacity-90"
      />

      <span aria-hidden className="relative mt-4 block font-mono text-lg tracking-[0.18em]">
        •••• •••• •••• {card.last4}
      </span>

      <span aria-hidden className="relative mt-3 flex items-end justify-between gap-2">
        <span className="text-xs opacity-80">
          <span className="block text-[0.6rem] uppercase tracking-wider opacity-70">
            {t('cards.expires')}
          </span>
          {expiryLabel(card.expMonth, card.expYear)}
        </span>
        <span className="text-xs font-semibold uppercase tracking-wide opacity-90">{card.asset}</span>
        <span className="font-display text-base font-bold italic">
          {card.scheme === 'visa' ? 'VISA' : 'mastercard'}
        </span>
      </span>

      {/* Frozen and dead states dim the whole card rather than adding a corner
          badge. The point of a freeze is that the card is *unusable*, and a small
          label beside a perfectly normal-looking card does not say that. */}
      {(frozen || dead) && (
        <span
          aria-hidden
          className="absolute inset-0 grid place-items-center bg-black/55 backdrop-blur-[2px]"
        >
          <span className="flex items-center gap-2 rounded-full bg-white/15 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide">
            {frozen ? <Snowflake className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
            {statusWord(t, card)}
          </span>
        </span>
      )}
    </>
  );

  const classes = cn(
    'relative aspect-[1.586] overflow-hidden rounded-2xl p-5 text-left text-white shadow-e2',
    widths[size],
    className,
  );
  const style = { backgroundImage: `linear-gradient(135deg, ${art.from}, ${art.to})` };
  // The mask is decorative; this is what a screen reader should say instead of
  // reading eight bullet characters one at a time.
  const label = t('cards.artLabel', {
    scheme: card.scheme === 'visa' ? 'Visa' : 'Mastercard',
    last4: card.last4,
    status: statusWord(t, card),
  });

  if (onClick) {
    return (
      <motion.button
        type="button"
        onClick={onClick}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: 'easeOut' }}
        whileHover={{ y: -3 }}
        className={cn(
          classes,
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2',
        )}
        style={style}
        aria-label={label}
      >
        {inner}
      </motion.button>
    );
  }

  return (
    <motion.figure
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: 'easeOut' }}
      className={classes}
      style={style}
      aria-label={label}
    >
      {inner}
    </motion.figure>
  );
}

function statusWord(t: ReturnType<typeof useT>, card: Card): string {
  if (card.status === 'frozen') return t('cards.statusFrozen');
  if (card.status === 'closed') return t('cards.statusClosed');
  if (card.status === 'expired') return t('cards.statusExpired');
  if (card.singleUseConsumed) return t('cards.statusUsed');
  return t('cards.statusActive');
}
