'use client';

import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { AlertTriangle, Check, Copy, FlaskConical, Info, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBillers } from '@/lib/use-payments-ii';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';
import { CATEGORY_KEY } from '@/components/bills/biller-grid';
import type { Biller, BillerCategory } from '@/lib/payments-ii';

/**
 * `/admin/bills` — the biller catalogue and its simulation controls (admin
 * screen 21).
 *
 * ## The simulation console is the centre of this screen, not a footnote
 *
 * `BillerGateway` simulates a biller estate with **reference-number triggers**:
 * a reference ending in a published suffix produces `ALREADY_PAID`,
 * `NOT_FOUND`, `OUTAGE` or `OVERDUE` instead of an ordinary bill. The gateway
 * *publishes* those suffixes rather than hiding them in its source — there is a
 * spec asserting it does — precisely so an operator or a marker can drive every
 * failure path deliberately.
 *
 * That makes this table the place where "simulate outages" (the doc's phrase)
 * actually happens: pick a biller, copy a trigger reference, and the payment
 * flow takes the branch you chose. Copying a ready-made reference is the whole
 * interaction, so it is one click.
 *
 * ## Add and edit are not offered, because they do not exist
 *
 * The catalogue is a fixed registry inside the gateway; there is no
 * `POST /billers`. A form that looked editable and silently discarded changes
 * would be worse than its absence, so the screen says what it is and
 * `docs/known-gaps.md` carries the entry. When the admin API arrives, the table
 * is already here to hang it on.
 */


export default function AdminBillsPage() {
  const t = useT();
  const { billers, isLoading, error, refetch } = useBillers();

  /*
   * Human wording for the gateway's trigger keys.
   *
   * Inside the component, not at module scope: `t` is a hook result that closes
   * over the current locale, so a module-level map would be built once in
   * whichever language happened to load first and then never change on toggle.
   */
  const TRIGGER_LABEL: Record<string, string> = {
    ALREADY_PAID: t('admin.triggerAlreadyPaid'),
    NOT_FOUND: t('admin.triggerNotFound'),
    OUTAGE: t('admin.triggerOutage'),
    OVERDUE: t('admin.triggerOverdue'),
  };
  const [query, setQuery] = useState('');
  const [copied, setCopied] = useState<string | null>(null);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (billers ?? []).filter(
      (b) =>
        q === '' ||
        b.name.toLowerCase().includes(q) ||
        t(CATEGORY_KEY[b.category]).toLowerCase().includes(q),
    );
  }, [billers, query, t]);

  const byCategory = useMemo(() => {
    const counts = new Map<BillerCategory, number>();
    for (const b of billers ?? []) counts.set(b.category, (counts.get(b.category) ?? 0) + 1);
    return counts;
  }, [billers]);

  /**
   * A reference that will fire a trigger for this biller.
   *
   * Padded to the biller's own `referenceLength` so it passes the length check
   * the user-facing screen applies before it ever reaches the gateway.
   */
  const triggerReference = (b: Biller, suffix: string) =>
    `${'0'.repeat(Math.max(0, b.referenceLength - suffix.length))}${suffix}`.slice(
      -b.referenceLength,
    );

  const copy = async (value: string, key: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(key);
    setTimeout(() => setCopied((c) => (c === key ? null : c)), 1600);
  };

  return (
    <div className="p-6">
      <header className="mb-6">
        <h1 className="text-xl font-semibold text-text">{t('admin.billers')}</h1>
        <p className="mt-1 text-sm text-muted">
          {t('admin.billersBlurb')}
        </p>
      </header>

      <p className="mb-5 flex items-start gap-2 rounded-lg bg-info/10 px-3 py-2.5 text-sm text-info">
        <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <span>
          {t('admin.readOnlyNotice')}
        </span>
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="relative flex-1 sm:max-w-xs">
          <span className="sr-only">{t('bills.search')}</span>
          <Search
            aria-hidden
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('bills.search')}
            className="w-full rounded-lg border border-border bg-surface py-2 pe-3 ps-9 text-sm text-text placeholder:text-muted focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
          />
        </label>

        <Button variant="outline" size="sm" onClick={() => void refetch()}>
          {t('admin.refresh')}
        </Button>

        <span className="ms-auto text-xs text-muted">
          {t('admin.billerCount', {
            shown: rows.length,
            total: billers?.length ?? 0,
            categories: byCategory.size,
          })}
        </span>
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      )}

      {isLoading && <p className="text-sm text-muted">{t('admin.loadingCatalogue')}</p>}

      {rows.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="overflow-x-auto rounded-xl border border-border"
        >
          <table className="w-full text-sm">
            <caption className="sr-only">{t('p.x.catalogue')}</caption>
            <thead className="bg-surface-2">
              <tr>
                <Th>{t('admin.biller')}</Th>
                <Th>{t('admin.category')}</Th>
                <Th>{t('admin.referenceFormat')}</Th>
                <Th>{t('admin.surcharge')}</Th>
                <Th>{t('admin.triggers')}</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((b) => (
                <tr key={b.id} className="bg-surface align-top">
                  <td className="px-3 py-3">
                    <span className="block font-medium text-text">{b.name}</span>
                    <span className="block font-mono text-xs text-muted">{b.id}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-3 text-muted">
                    {t(CATEGORY_KEY[b.category])}
                  </td>
                  <td className="px-3 py-3 text-muted">
                    <span className="block">{b.referenceHint}</span>
                    <span className="block text-xs">{t('admin.digits', { count: b.referenceLength })}</span>
                  </td>
                  <td className="px-3 py-3">
                    {b.chargesSurcharge ? (
                      <span className="rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
                        {t('admin.yes')}
                      </span>
                    ) : (
                      <span className="text-xs text-muted">{t('admin.no')}</span>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {b.triggers && Object.keys(b.triggers).length > 0 ? (
                      <ul className="flex flex-col gap-1.5">
                        {Object.entries(b.triggers).map(([key, suffix]) => {
                          const reference = triggerReference(b, suffix);
                          const copyKey = `${b.id}:${key}`;
                          return (
                            <li key={key} className="flex items-center gap-2">
                              <FlaskConical
                                className="h-3.5 w-3.5 shrink-0 text-violet"
                                aria-hidden
                              />
                              <span className="min-w-44 text-xs text-muted">
                                {TRIGGER_LABEL[key] ?? key}
                              </span>
                              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs text-text">
                                {reference}
                              </code>
                              <button
                                type="button"
                                onClick={() => void copy(reference, copyKey)}
                                aria-label={t('p.x.copyTrigger', { trigger: TRIGGER_LABEL[key] ?? key, biller: b.name })}
                                className={cn(
                                  'rounded-md p-1 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                                  copied === copyKey
                                    ? 'text-success'
                                    : 'text-muted hover:bg-surface-2 hover:text-text',
                                )}
                              >
                                {copied === copyKey ? (
                                  <Check className="h-3.5 w-3.5" aria-hidden />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" aria-hidden />
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-xs text-muted">
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                        {t('admin.noTriggers')}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </motion.div>
      )}

      {!isLoading && rows.length === 0 && (
        <p className="rounded-xl border border-dashed border-border p-10 text-center text-sm text-muted">
          {query ? t('admin.noSearchMatch') : t('admin.catalogueEmpty')}
        </p>
      )}
    </div>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return (
    <th
      scope="col"
      className="whitespace-nowrap px-3 py-2 text-start text-xs font-semibold text-muted"
    >
      {children}
    </th>
  );
}
