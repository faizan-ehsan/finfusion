'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { Ban, Share2 } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { Button } from '@/components/ui/button';
import { QrDisplay } from '@/components/pay/qr-display';
import {
  Amount,
  CopyField,
  EmptyState,
  ErrorState,
  RowSkeleton,
  StatusPill,
  formatRelative,
  useStatusLabel,
} from '@/components/pay/shared';
import { useT } from '@/lib/i18n';
import { payments } from '@/lib/payments';
import { pk, useLink, usePaymentAction } from '@/lib/use-payments';
import { ApiError } from '@/lib/api';

/**
 * `/links/[id]` — one link, its QR, and who has paid it (web screen 30).
 *
 * The QR encodes the same public URL the share button copies: one artefact, two
 * ways to hand it over, so they cannot drift apart.
 */
export default function LinkDetailPage() {
  const t = useT();
  const statusLabel = useStatusLabel();
  const { id } = useParams<{ id: string }>();
  // Through `useLink`, which selects from the list. There is no owner endpoint
  // for a single link: `GET /links/{uuid}` falls through to the *public*
  // `GET /links/:token` route, finds no link with that token, and 404s — which
  // is why this screen said "That link could not be found" for every link that
  // has ever existed. The direct fetch it used to do could not have worked.
  const { link, payments: paid, error: loadError } = useLink(id);
  const { run } = usePaymentAction();
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const error = actionError ?? loadError;

  const cancel = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await run(() => payments.cancelLink(id), [pk.links, pk.link(id)]);
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : t('p.ld.cancelFailed'));
    } finally {
      setBusy(false);
    }
  };

  if (error && !link) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('p.ld.title')} back="/links" />
        <ErrorState message={error} />
      </div>
    );
  }

  if (!link) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <PageHeader title={t('p.ld.title')} back="/links" />
        <RowSkeleton rows={4} />
      </div>
    );
  }

  const shareUrl = link.url;

  return (
    <div className="mx-auto max-w-lg px-4 py-8">
      <PageHeader title={t('p.ld.title')} back="/links" />

      <div className="animate-fade-up space-y-6">
        <div className="flex flex-col items-center rounded-xl border border-border bg-surface p-6">
          {link.status === 'active' ? (
            <QrDisplay value={shareUrl} size={200} label={t('p.ld.qr')} />
          ) : (
            <div className="grid h-[200px] w-[200px] place-items-center rounded-lg bg-surface-2 text-center text-sm text-muted">
              {t('p.ld.closed', { status: statusLabel(link.status) })}
            </div>
          )}
          <p className="mt-4 font-display text-2xl font-bold">
            {link.amount ? `${link.amount} ${link.asset}` : t('p.ld.any')}
          </p>
          {link.title && <p className="text-sm text-muted">{link.title}</p>}
          <div className="mt-3">
            <StatusPill status={link.status} />
          </div>
        </div>

        <CopyField label={t('p.ld.link')} value={shareUrl} mono={false} />

        {link.status === 'active' && (
          <Button
            variant="outline"
            block
            onClick={() => {
              if (navigator.share) {
                void navigator.share({ url: shareUrl, title: link.title ?? t('p.ld.shareTitle') });
              } else {
                void navigator.clipboard.writeText(shareUrl);
              }
            }}
          >
            <Share2 className="h-4 w-4" aria-hidden /> {t('p.ld.share')}
          </Button>
        )}

        <section>
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">{t('p.ld.payments')}</h2>
            {Number(link.paidTotal) > 0 && (
              <Amount value={link.paidTotal} asset={link.asset} size="sm" direction="in" />
            )}
          </div>

          {paid.length === 0 ? (
            <EmptyState
              icon={Share2}
              title={t('p.ld.none')}
              body={t('p.ld.noneBody')}
            />
          ) : (
            <ul className="divide-y divide-border rounded-xl border border-border">
              {paid.map((p) => (
                <li key={p.id} className="flex items-center gap-3 p-3.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{p.payerName ?? t('p.ld.someone')}</p>
                    <p className="text-sm text-muted">
                      {/* A guest's name is self-declared, so it is labelled
                          rather than presented as verified. */}
                      {p.guest ? t('p.ld.guest') : t('p.ld.member')} ·{' '}
                      {formatRelative(p.createdAt)}
                    </p>
                  </div>
                  <Amount value={p.amount} asset={p.asset} size="sm" direction="in" />
                </li>
              ))}
            </ul>
          )}
        </section>

        {error && <ErrorState message={error} />}

        {link.status === 'active' && (
          <Button variant="ghost" block loading={busy} onClick={() => void cancel()}>
            <Ban className="h-4 w-4" aria-hidden /> {t('p.ld.deactivate')}
          </Button>
        )}
      </div>
    </div>
  );
}
