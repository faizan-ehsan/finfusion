'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, ScanLine, Search, Star, UserRound, X } from 'lucide-react';
import { payments, type Counterparty, type ResolvedRecipient } from '@/lib/payments';
import { useContacts } from '@/lib/use-payments';
import { ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { useT, type MessageKey } from '@/lib/i18n';

type Tab = 'contacts' | 'handle' | 'scan';

/**
 * Picks who to pay (M03 §2: "recipient picker w/ tabs contact/tag/scan").
 *
 * ## Resolution happens before confirmation, deliberately
 *
 * A handle is resolved to a *named person* the moment the user stops typing, and
 * the name is what they confirm against. This is the same idea as bank title
 * fetch: the failure it prevents is a mistyped handle becoming an irreversible
 * payment, and no amount of care at the confirm step recovers from confirming an
 * identifier you cannot read.
 *
 * Resolution is debounced rather than fired per keystroke — every keystroke would
 * be a request the server has to rate-limit, and an in-flight lookup for `@ayes`
 * is worthless once `@ayesha` exists.
 */
export function RecipientPicker({
  onPick,
  onScan,
}: {
  onPick: (r: ResolvedRecipient, handle: string) => void;
  /** Opens the scanner. Separate screen, so the picker stays presentational. */
  onScan?: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<Tab>('contacts');
  const [handle, setHandle] = useState('');
  const [resolving, setResolving] = useState(false);
  const [resolved, setResolved] = useState<ResolvedRecipient | null>(null);
  const [error, setError] = useState<string | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Through the query layer rather than a `useEffect` fetch: it waits for the
  // session to hydrate, retries, and caches — none of which the hand-rolled
  // version did, which is why this list was permanently empty.
  const { favourites, recents, isLoading: contactsLoading } = useContacts();

  useEffect(() => {
    setResolved(null);
    setError(null);
    if (debounce.current) clearTimeout(debounce.current);
    const value = handle.trim();
    if (value.length < 3) return;

    debounce.current = setTimeout(() => {
      setResolving(true);
      payments
        .resolve(value)
        .then((r) => setResolved(r))
        .catch((e) =>
          setError(
            e instanceof ApiError && e.status === 404
              ? t('p.rp.noMatch')
              : t('p.rp.failed'),
          ),
        )
        .finally(() => setResolving(false));
    }, 350);

    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [handle, t]);

  const tabs: Array<{ id: Tab; label: string; icon: typeof UserRound }> = [
    { id: 'contacts', label: t('p.rp.contacts'), icon: Star },
    { id: 'handle', label: t('p.rp.handle'), icon: Search },
    { id: 'scan', label: t('p.rp.scan'), icon: ScanLine },
  ];

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label={t('p.rp.how')}
        className="flex gap-1 rounded-lg bg-surface-2 p-1"
      >
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => (id === 'scan' && onScan ? onScan() : setTab(id))}
            className={cn(
              'flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-all duration-200',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              tab === id ? 'bg-bg text-text shadow-e1' : 'text-muted hover:text-text',
            )}
          >
            <Icon className="h-4 w-4" aria-hidden />
            <span className="hidden sm:inline">{label}</span>
            <span className="sr-only sm:hidden">{label}</span>
          </button>
        ))}
      </div>

      {tab === 'contacts' && (
        <ContactColumns
          loading={contactsLoading}
          contacts={favourites}
          recents={recents}
          onPick={(c) => {
            // Someone with no @tag cannot be addressed from here: the send API
            // takes a handle, and `resolve` deliberately never hands back the
            // email or phone that found them (it would make the endpoint a
            // lookup oracle). So punt to the handle tab rather than firing a
            // pick that would 404 — which is what the previous version did for
            // *everyone*, tag or not.
            if (!c.tag) {
              setTab('handle');
              setError(t('p.rp.noTag', { name: c.displayName }));
              return;
            }
            // Straight through otherwise, rather than filling the handle box and
            // making the user watch it re-resolve someone they just picked.
            onPick(
              {
                userId: c.userId,
                displayName: c.displayName,
                tag: c.tag,
                avatarKey: null,
                matchedOn: 'tag',
              },
              `@${c.tag}`,
            );
          }}
        />
      )}

      {tab === 'handle' && (
        <div className="space-y-3">
          <label htmlFor="handle" className="block text-sm font-medium">
            {t('p.rp.who')}
          </label>
          <div className="relative">
            <input
              id="handle"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder={t('p.rp.ph')}
              dir="ltr"
              autoComplete="off"
              spellCheck={false}
              className="h-12 w-full rounded-md border border-border bg-bg px-4 pe-11 text-base outline-none transition-shadow focus:border-primary focus:ring-2 focus:ring-primary/30"
              aria-describedby={error ? 'handle-error' : undefined}
              aria-invalid={Boolean(error)}
            />
            <span className="absolute end-3 top-1/2 -translate-y-1/2 text-muted">
              {resolving ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-label={t('p.rp.looking')} />
              ) : handle ? (
                <button
                  type="button"
                  onClick={() => setHandle('')}
                  aria-label={t('p.rp.clear')}
                  className="rounded p-1 hover:bg-surface-2"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              ) : (
                <Search className="h-5 w-5" aria-hidden />
              )}
            </span>
          </div>

          {error && (
            <p id="handle-error" role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          {resolved && (
            <div className="animate-fade-up rounded-lg border border-border bg-surface p-4">
              <div className="flex items-center gap-3">
                <div className="grid h-11 w-11 place-items-center rounded-full bg-gradient-brand text-sm font-bold text-white">
                  {initials(resolved.displayName)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold">{resolved.displayName}</p>
                  <p className="truncate text-sm text-muted">
                    {resolved.tag ? `@${resolved.tag}` : handle}
                    <span className="ms-2 text-xs uppercase tracking-wide">
                      {t(`p.rp.matched.${resolved.matchedOn}` as MessageKey)}
                    </span>
                  </p>
                </div>
                <Button size="sm" onClick={() => onPick(resolved, handle.trim())}>
                  {t('p.rp.continue')}
                </Button>
              </div>
              {/* Stated plainly, because this is the moment a mistyped handle
                  becomes someone else's money. */}
              <p className="mt-3 text-xs text-muted">
                {t('p.rp.warn')}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ContactColumns({
  contacts,
  recents,
  loading,
  onPick,
}: {
  contacts: Counterparty[] | null;
  recents: Counterparty[] | null;
  loading: boolean;
  onPick: (c: Counterparty) => void;
}) {
  const t = useT();
  if (loading || contacts === null || recents === null) {
    return (
      <div className="space-y-2" aria-busy>
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-14 animate-pulse rounded-lg bg-surface-2" />
        ))}
      </div>
    );
  }

  const sections = [
    { id: 'fav', title: t('p.rp.favourites'), items: contacts },
    { id: 'recent', title: t('p.rp.recent'), items: recents },
  ].filter((s) => s.items.length > 0);

  if (sections.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border p-8 text-center">
        <UserRound className="mx-auto h-8 w-8 text-muted" aria-hidden />
        <p className="mt-3 font-medium">{t('p.rp.none')}</p>
        <p className="mt-1 text-sm text-muted">
          {t('p.rp.noneBody')}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {sections.map((section) => (
        <div key={section.id}>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">
            {section.title}
          </h3>
          <ul className="space-y-1">
            {section.items.map((c) => (
              <li key={`${section.id}-${c.userId}`}>
                <button
                  onClick={() => onPick(c)}
                  className="flex w-full items-center gap-3 rounded-lg p-2.5 text-start transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-surface-2 text-sm font-semibold">
                    {initials(c.displayName)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{c.displayName}</p>
                    <p className="truncate text-sm text-muted">
                      {c.tag ? <bdi>@{c.tag}</bdi> : t('p.rp.noTagShort')}
                      {c.count > 0 && (
                        <span className="text-muted">
                          {' · '}
                          {c.count === 1 ? t('p.rp.payments1') : t('p.rp.paymentsN', { count: c.count })}
                        </span>
                      )}
                    </p>
                  </div>
                  {c.favorite && <Star className="h-4 w-4 fill-accent text-accent" aria-label={t('p.rp.favourite')} />}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/**
 * Defensive about its input on purpose.
 *
 * This threw `Cannot read properties of undefined (reading 'split')` and took
 * the entire `/send` screen down to a white page with a client-side exception —
 * because a mistyped API response left one name undefined. A helper that draws
 * two letters in a circle should degrade to drawing nothing; it should never be
 * the reason a person cannot send money.
 */
function initials(name: string | null | undefined): string {
  return (name ?? '')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
}
