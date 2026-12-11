'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CreditCard, Plus, Snowflake } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, RowSkeleton } from '@/components/pay/shared';
import { CardArt } from '@/components/cards/card-art';
import { useCards, useFreeze } from '@/lib/use-cards';
import { useT } from '@/lib/i18n';

/**
 * `/cards` — the card carousel (web screen 48).
 *
 * ## A responsive rail, not a carousel widget
 *
 * The screens doc asks for a "card-art carousel". On a phone this is a
 * horizontally snapping rail; above `sm` it becomes a grid. A JS carousel with
 * arrows and dots would be worse at both: it breaks keyboard navigation, it
 * needs its own focus management, and on a desktop it hides cards behind a
 * control when there is room to simply show them.
 *
 * `snap-x` plus `overflow-x-auto` gets the phone behaviour from the browser,
 * which means it scrolls with a trackpad, a touch, a scrollbar and the keyboard
 * without any of that being written here.
 */
export default function CardsPage() {
  const t = useT();
  const router = useRouter();
  const { cards, isLoading, error, refetch } = useCards();

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('cards.title')} />

      <div className="mb-6">
        <Link href="/cards/new">
          <Button size="sm">
            <Plus className="h-4 w-4" aria-hidden /> {t('cards.create')}
          </Button>
        </Link>
      </div>

      {error && <ErrorState message={error} onRetry={() => void refetch()} />}
      {isLoading && <RowSkeleton rows={2} />}

      {cards && cards.length > 0 && (
        <ul
          className="-mx-4 flex snap-x snap-mandatory gap-4 overflow-x-auto px-4 pb-4 sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0"
          aria-label={t('cards.title')}
        >
          {cards.map((card) => (
            <li key={card.id} className="w-[85%] shrink-0 snap-center sm:w-auto">
              <CardArt card={card} onClick={() => router.push(`/cards/${card.id}`)} />

              <div className="mt-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-text">
                    {card.label ?? t(`cards.type${cap(card.type)}` as never)}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {card.merchantLockName
                      ? t('cards.lockToMerchant') + ' · ' + card.merchantLockName
                      : `•••• ${card.last4}`}
                  </p>
                </div>

                {/* Quick freeze, which the screens doc asks for by name. Only on
                    a card that can still be used — offering it on a closed card
                    would be a button that does nothing. */}
                {(card.status === 'active' || card.status === 'frozen') && (
                  <QuickFreeze cardId={card.id} frozen={card.status === 'frozen'} />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {cards?.length === 0 && (
        <EmptyState
          icon={CreditCard}
          title={t('cards.none')}
          body={t('cards.noneBody')}
          action={
            <Link href="/cards/new">
              <Button>
                <Plus className="h-4 w-4" aria-hidden /> {t('cards.create')}
              </Button>
            </Link>
          }
        />
      )}
    </div>
  );
}

function QuickFreeze({ cardId, frozen }: { cardId: string; frozen: boolean }) {
  const t = useT();
  const freeze = useFreeze(cardId);
  return (
    <Button
      size="sm"
      variant={frozen ? 'outline' : 'ghost'}
      loading={freeze.isPending}
      onClick={() => freeze.mutate(!frozen)}
      aria-label={frozen ? t('cards.unfreeze') : t('cards.freeze')}
    >
      <Snowflake className="h-4 w-4" aria-hidden />
      <span className="hidden sm:inline">{frozen ? t('cards.unfreeze') : t('cards.freeze')}</span>
    </Button>
  );
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
