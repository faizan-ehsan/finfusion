'use client';

import { useState, type ReactNode } from 'react';
import { Paperclip } from 'lucide-react';
import { cn } from '@/lib/cn';
import { Notice } from '@/components/merchant/ui';

/** Who wrote a thread item. The service's own four parties. */
export type DisputeParty = 'customer' | 'merchant' | 'platform' | 'system';

/**
 * One entry in a dispute's thread, as both the customer's and the business's
 * views send it (`DisputeItemView` in the merchant service) — a message, a file,
 * or a change of state.
 */
export interface DisputeThreadEntry {
  id: string;
  party: DisputeParty;
  kind: 'message' | 'file' | 'state';
  body: string | null;
  file: { name: string; contentType: string; size: number } | null;
  state: { from: string | null; to: string } | null;
  createdAt: string;
}

/**
 * DisputeThread — the conversation of a dispute (M06 §3's reusable
 * `DisputeThread`), shared by the business's resolution center
 * (`/m/disputes/[id]`), the customer's dispute page (`/disputes/[id]`) and the
 * reviewer's (`/admin/disputes/[id]`, admin #27).
 *
 * The two sides read the same thread from opposite chairs, so what differs is
 * passed in rather than forked: whose messages sit on the reader's side
 * (`viewer`), what each party is called (the business is "you" to itself and its
 * name to the customer), how a change of state is worded (the service's
 * "lost" is the business losing — "decided for you" to the customer), and how a
 * file is fetched (each side has its own authorised route). Messages are
 * isolated with `<bdi>` so an English note keeps its order in an Urdu page.
 */
export function DisputeThread<T extends DisputeThreadEntry>({
  items,
  viewer,
  label,
  partyLabel,
  stateLine,
  time,
  download,
  downloadLabel,
  sizeLabel,
  errorText,
  testId,
}: {
  items: T[];
  /** The party reading — their messages sit at the end of the line. The reviewer reads as `platform`. */
  viewer: 'customer' | 'merchant' | 'platform';
  /** The list's accessible name. */
  label: string;
  partyLabel: (party: DisputeParty) => string;
  /** The words for a change of state, e.g. "Under review" or "Decided for you". */
  stateLine: (item: T) => ReactNode;
  time: (iso: string) => ReactNode;
  /** Fetches and saves the item's file; a thrown error is shown under the thread. */
  download: (item: T) => Promise<void>;
  downloadLabel: (fileName: string) => string;
  sizeLabel: (kb: number) => string;
  errorText: (e: unknown) => string;
  testId?: string;
}) {
  const [error, setError] = useState<string | null>(null);

  async function save(item: T) {
    setError(null);
    try {
      await download(item);
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <div className="space-y-3">
      <ol className="space-y-3" aria-label={label} data-testid={testId}>
        {items.map((it) => {
          if (it.kind === 'state' && it.state) {
            return (
              <li key={it.id} className="flex items-center justify-center gap-2 text-center text-xs text-muted">
                <span className="h-px flex-1 bg-border" aria-hidden />
                <span>
                  {stateLine(it)} · <bdi>{time(it.createdAt)}</bdi>
                </span>
                <span className="h-px flex-1 bg-border" aria-hidden />
              </li>
            );
          }
          const mine = it.party === viewer;
          return (
            <li key={it.id} className={cn('flex', mine ? 'justify-end' : 'justify-start')}>
              <div
                className={cn(
                  'max-w-[85%] rounded-2xl px-4 py-2.5 text-sm',
                  mine ? 'bg-primary/10' : it.party === 'platform' ? 'border border-info/30 bg-info/8' : 'bg-surface-2',
                )}
              >
                <p className="mb-0.5 text-xs font-semibold text-muted">{partyLabel(it.party)}</p>
                {it.body && (
                  <p className="whitespace-pre-line">
                    <bdi>{it.body}</bdi>
                  </p>
                )}
                {it.kind === 'file' && it.file && (
                  <button
                    type="button"
                    onClick={() => void save(it)}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-md text-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    aria-label={downloadLabel(it.file.name)}
                  >
                    <Paperclip className="h-4 w-4" aria-hidden />
                    <bdi>{it.file.name}</bdi>
                    <span className="text-xs text-muted">{sizeLabel(Math.max(1, Math.round(it.file.size / 1024)))}</span>
                  </button>
                )}
                <p className="mt-1 text-[11px] text-muted">
                  <bdi>{time(it.createdAt)}</bdi>
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {error && <Notice tone="danger">{error}</Notice>}
    </div>
  );
}
