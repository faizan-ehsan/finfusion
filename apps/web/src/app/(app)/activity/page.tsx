'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Download, FileText, Receipt, Search, SlidersHorizontal } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import {
  Amount,
  DirectionIcon,
  EmptyState,
  ErrorState,
  KindIcon,
  Ltr,
  RowSkeleton,
  StatusPill,
  formatRelative,
} from '@/components/pay/shared';
import { ACTIVITY_KINDS, payments, type ActivityItem, type ActivityKind } from '@/lib/payments';
import { useT, type MessageKey } from '@/lib/i18n';
import { getAccessToken } from '@/lib/api';
import { useActivity } from '@/lib/use-payments';
import { FlowSparkline } from '@/components/pay/flow-sparkline';
import { cn } from '@/lib/cn';

type Filter = 'all' | 'in' | 'out' | 'pending';

/**
 * `/activity` — unified history (web screen 14).
 *
 * ## Filtering and search are client-side, deliberately
 *
 * The API paginates by cursor over a UNION of three tables; a server-side filter
 * would need those predicates pushed into every branch. For a personal history —
 * hundreds of rows, not millions — filtering what has been fetched is instant,
 * works offline, and avoids a round trip per keystroke. The moment someone has
 * enough history for that to matter, this becomes a server concern and the
 * cursor already supports it.
 *
 * The count is always stated ("12 of 40 shown") so a filter can never quietly
 * hide money.
 */
export default function ActivityPage() {
  const t = useT();
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  /**
   * Downloads an export with the bearer token attached, then saves the blob.
   *
   * Shared by CSV and PDF because the only difference is the URL: both need the
   * token (an `<a href>` cannot carry it), and both should keep the filename the
   * server chose so the date in it stays true.
   */
  const download = useCallback(async (url: string, fallbackName: string) => {
    setExporting(true);
    setError(null);
    try {
      const token = getAccessToken();
      const res = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));

      // The server names the file in Content-Disposition; keep its name rather
      // than inventing one, so the date in it stays true.
      const disposition = res.headers.get('content-disposition') ?? '';
      const named = /filename="([^"]+)"/.exec(disposition)?.[1];
      const href = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = href;
      a.download = named ?? fallbackName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(href);
    } catch {
      setError(t('p.ac.exportFailed'));
    } finally {
      setExporting(false);
    }
  }, [t]);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [kind, setKind] = useState<'all' | ActivityKind>('all');
  const [asset, setAsset] = useState('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  // First page from the shared query — cached, refetched on focus, and
  // invalidated when a send settles, so the feed cannot go stale behind a tab.
  const { page, isLoading, error: queryError, refetch } = useActivity();

  useEffect(() => {
    if (!page) return;
    setItems(page.data);
    setCursor(page.meta.nextCursor);
    setHasMore(page.meta.hasMore);
    setLoading(false);
  }, [page]);

  useEffect(() => {
    setLoading(isLoading);
    setError(queryError);
  }, [isLoading, queryError]);

  /** Further pages append to what the query gave us. */
  const load = useCallback(
    async (after?: string) => {
      if (!after) {
        void refetch();
        return;
      }
      try {
        const next = await payments.activity({ limit: 25, cursor: after });
        setItems((prev) => [...prev, ...next.data]);
        setCursor(next.meta.nextCursor);
        setHasMore(next.meta.hasMore);
      } catch {
        setError(t('p.ac.moreFailed'));
      } finally {
        setLoadingMore(false);
      }
    },
    [refetch, t],
  );

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((i) => {
      if (filter === 'in' && i.direction !== 'in') return false;
      if (filter === 'out' && i.direction !== 'out') return false;
      if (filter === 'pending' && !/pending|processing|initiated/i.test(i.status)) return false;
      // Screen 14 asks for type / asset / date alongside status. Kept separate
      // from the direction pills rather than crammed in with them: direction is
      // the one people reach for constantly, and these three are the ones they
      // reach for when hunting something specific.
      if (kind !== 'all' && i.kind !== kind) return false;
      if (asset !== 'all' && i.asset !== asset) return false;
      if (from && i.occurredAt.slice(0, 10) < from) return false;
      if (to && i.occurredAt.slice(0, 10) > to) return false;
      if (!q) return true;
      return (
        i.counterparty.toLowerCase().includes(q) ||
        i.from.name.toLowerCase().includes(q) ||
        i.to.name.toLowerCase().includes(q) ||
        (i.note ?? '').toLowerCase().includes(q) ||
        i.amount.includes(q)
      );
    });
  }, [items, filter, query, kind, asset, from, to]);

  /** Only the assets actually present, so the menu never offers an empty result. */
  const assets = useMemo(
    () => [...new Set(items.map((i) => i.asset))].sort(),
    [items],
  );
  const extraFiltersActive = kind !== 'all' || asset !== 'all' || Boolean(from) || Boolean(to);

  const filters: Array<{ id: Filter; label: string }> = [
    { id: 'all', label: t('p.ac.all') },
    { id: 'in', label: t('p.ac.in') },
    { id: 'out', label: t('p.ac.out') },
    { id: 'pending', label: t('p.ac.pending') },
  ];

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <PageHeader title={t('p.ac.title')} />

      {items.length > 0 && (
        <FlowSparkline items={items} className="mb-6 rounded-xl border border-border p-5" />
      )}

      <div className="mb-6 space-y-3">
        <div className="relative">
          <Search
            className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
            aria-hidden
          />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('p.ac.searchPh')}
            aria-label={t('p.ac.search')}
            className="h-11 w-full rounded-md border border-border bg-bg ps-10 pe-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* This icon was decorative — the only filters were the direction
              pills. It now opens the type / asset / date controls screen 14
              asks for. */}
          <button
            onClick={() => setShowFilters((v) => !v)}
            aria-expanded={showFilters}
            aria-label={t('p.ac.moreFilters')}
            className={cn(
              'rounded-md p-1.5 transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              extraFiltersActive ? 'bg-primary/12 text-primary' : 'text-muted hover:text-text',
            )}
          >
            <SlidersHorizontal className="h-4 w-4" aria-hidden />
          </button>
          <div role="group" aria-label={t('p.ac.filter')} className="flex flex-wrap gap-1.5">
            {filters.map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                aria-pressed={filter === f.id}
                className={cn(
                  'rounded-full px-3 py-1.5 text-sm font-medium transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  filter === f.id
                    ? 'bg-primary text-primary-fg'
                    : 'bg-surface-2 text-muted hover:text-text',
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
          {/*
            A button, not an `<a href>`. The endpoint requires a bearer token
            and the browser does not attach the in-memory one to a plain
            navigation, so the anchor this replaces downloaded a 401 body
            saved as `export`. Fetching it properly and saving the blob is the
            only way to send the token — the same reason `ReceiptView` fetches
            rather than iframes.
          */}
          <div className="ms-auto flex gap-2">
            <button
              onClick={() => void download(payments.exportUrl(), 'finfusion-activity.csv')}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm font-medium transition-colors hover:bg-surface-2 disabled:opacity-60"
            >
              <Download className="h-4 w-4" aria-hidden />
              {exporting ? t('p.ac.preparing') : t('p.ac.csv')}
            </button>
            {/* Screen 14 asks for CSV *and* PDF. They are not the same thing:
                CSV is data to load somewhere else, the statement is a document
                to hand to a landlord or an accountant. */}
            <button
              onClick={() => void download(payments.statementUrl(), 'finfusion-statement.pdf')}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm font-medium transition-colors hover:bg-surface-2 disabled:opacity-60"
            >
              <FileText className="h-4 w-4" aria-hidden />
              {exporting ? t('p.ac.preparing') : t('p.ac.pdf')}
            </button>
          </div>
        </div>

        {showFilters && (
          <div className="animate-fade-up grid gap-3 rounded-xl border border-border bg-surface p-4 sm:grid-cols-2">
            <div>
              <label htmlFor="f-kind" className="mb-1.5 block text-xs font-medium text-muted">
                {t('p.ac.type')}
              </label>
              <select
                id="f-kind"
                value={kind}
                onChange={(e) => setKind(e.target.value as typeof kind)}
                className="h-10 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              >
                <option value="all">{t('activity.typeAll')}</option>
                {ACTIVITY_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(TYPE_LABEL[k])}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="f-asset" className="mb-1.5 block text-xs font-medium text-muted">
                {t('p.ac.currency')}
              </label>
              <select
                id="f-asset"
                value={asset}
                onChange={(e) => setAsset(e.target.value)}
                className="h-10 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              >
                <option value="all">{t('p.ac.allCurrencies')}</option>
                {assets.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="f-from" className="mb-1.5 block text-xs font-medium text-muted">
                {t('p.ac.from')}
              </label>
              <input
                id="f-from"
                type="date"
                value={from}
                max={to || undefined}
                onChange={(e) => setFrom(e.target.value)}
                className="h-10 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              />
            </div>
            <div>
              <label htmlFor="f-to" className="mb-1.5 block text-xs font-medium text-muted">
                {t('p.ac.to')}
              </label>
              <input
                id="f-to"
                type="date"
                value={to}
                min={from || undefined}
                onChange={(e) => setTo(e.target.value)}
                className="h-10 w-full rounded-md border border-border bg-bg px-3 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
              />
            </div>
            {extraFiltersActive && (
              <button
                onClick={() => {
                  setKind('all');
                  setAsset('all');
                  setFrom('');
                  setTo('');
                }}
                className="justify-self-start text-sm font-medium text-primary underline-offset-4 hover:underline sm:col-span-2"
              >
                {t('p.ac.clearThese')}
              </button>
            )}
          </div>
        )}
      </div>

      {loading && <RowSkeleton rows={6} />}
      {error && <ErrorState message={error} onRetry={() => void load()} />}

      {!loading && !error && items.length === 0 && (
        <EmptyState
          icon={Receipt}
          title={t('p.ac.empty')}
          body={t('p.ac.emptyBody')}
          action={
            <Link href="/send">
              <Button>{t('p.ac.first')}</Button>
            </Link>
          }
        />
      )}

      {!loading && !error && items.length > 0 && (
        <>
          {/* Never let a filter silently hide money. */}
          <p className="mb-3 text-sm text-muted" aria-live="polite">
            <Ltr>
              {shown.length === items.length
                ? items.length === 1
                  ? t('p.ac.count1')
                  : t('p.ac.countN', { count: items.length })
                : t('p.ac.shown', { shown: shown.length, total: items.length })}
            </Ltr>
          </p>

          {shown.length === 0 ? (
            <EmptyState
              icon={Search}
              title={t('p.ac.noMatch')}
              body={t('p.ac.noMatchBody')}
              action={
                <Button
                  variant="outline"
                  onClick={() => {
                    setQuery('');
                    setFilter('all');
                  }}
                >
                  {t('p.ac.clear')}
                </Button>
              }
            />
          ) : (
            <ul className="divide-y divide-border rounded-xl border border-border">
              {shown.map((item) => (
                <li key={item.id}>
                  <Link
                    href={`/activity/${item.id}`}
                    className="flex items-center gap-3 p-3.5 transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:p-4"
                  >
                    <DirectionIcon direction={item.direction} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">
                        {item.direction === 'out' ? item.to.name : item.from.name}
                      </p>
                      <p className="flex items-center gap-1.5 truncate text-sm text-muted">
                        <KindIcon kind={item.kind} />
                        <span className="truncate">{item.note ?? labelFor(item, t)}</span>
                        <span aria-hidden>·</span>
                        <time dateTime={item.occurredAt}>
                          <Ltr>{formatRelative(item.occurredAt)}</Ltr>
                        </time>
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <Amount value={item.total} asset={item.asset} direction={item.direction} />
                      {!/settled|succeeded|completed|paid|delivered/i.test(item.status) && (
                        <StatusPill status={item.status} />
                      )}
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}

          {hasMore && (
            <div className="mt-4 text-center">
              <Button
                variant="outline"
                loading={loadingMore}
                onClick={() => {
                  setLoadingMore(true);
                  void load(cursor ?? undefined);
                }}
              >
                {t('p.ac.loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** The filter menu's name for each kind. Typed as a full record so a new kind cannot be missing. */
const TYPE_LABEL: Record<ActivityKind, MessageKey> = {
  payment: 'activity.typePayment',
  transfer: 'activity.typeTransfer',
  link_payment: 'activity.typeLink',
  bill: 'activity.typeBill',
  topup: 'activity.typeTopup',
  donation: 'activity.typeDonation',
  voucher: 'activity.typeVoucher',
  remittance: 'activity.typeRemittance',
  merchant_payment: 'activity.typeMerchant',
  merchant_refund: 'activity.typeMerchantRefund',
  merchant_withdrawal: 'activity.typeBusinessWithdrawal',
  card: 'activity.typeCard',
  agent_cash: 'g.act.typeAgentCash',
};

/**
 * What a row says when the movement has no note of its own.
 *
 * Every kind has an answer. This used to know three, so a bill, a top-up or a
 * remittance read as a bare "Sent" — true, and useless when scanning a month
 * for the electricity bill.
 */
function labelFor(item: ActivityItem, t: (key: MessageKey) => string): string {
  const out = item.direction === 'out';
  switch (item.kind) {
    case 'transfer':
      return t(item.category === 'wire' ? 'activity.kindWire' : 'activity.kindInstant');
    case 'link_payment':
      return t('activity.kindLink');
    case 'bill':
      return t('activity.kindBill');
    case 'topup':
      return t('activity.kindTopup');
    case 'donation':
      return t('activity.kindDonation');
    case 'voucher':
      return t(out ? 'activity.kindVoucherBought' : 'activity.kindVoucherRedeemed');
    case 'remittance':
      return t(out ? 'activity.kindRemittance' : 'activity.kindRemittanceIn');
    case 'merchant_payment':
      return t('activity.kindPurchase');
    case 'merchant_refund':
      return t('activity.kindMerchantRefund');
    case 'merchant_withdrawal':
      return t('activity.kindBusinessWithdrawal');
    case 'agent_cash':
      return t(item.category === 'cash_out' ? 'g.act.cashOut' : 'g.act.cashIn');
    case 'card':
      return t(
        item.category === 'capture'
          ? 'activity.kindCardPurchase'
          : item.category === 'refund'
            ? 'activity.kindCardRefund'
            : item.category === 'chargeback_reversal'
              ? 'activity.kindCardChargebackReversed'
              : 'activity.kindCardChargeback',
      );
    default:
      if (item.category === 'scheduled') return t('activity.kindScheduled');
      if (item.category === 'request') return t('activity.kindRequest');
      return t(out ? 'activity.kindSent' : 'activity.kindReceived');
  }
}
