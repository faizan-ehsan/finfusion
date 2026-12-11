'use client';

import { useCallback, useEffect, useState } from 'react';
import { Download, FileText, Printer, Share2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ErrorState } from './shared';
import { payments } from '@/lib/payments';
import { fetchDocument, refreshSession } from '@/lib/api';
import { useT } from '@/lib/i18n';

export type ReceiptState = 'loading' | 'ready' | 'pending' | 'failed';

/**
 * Fetches and displays a receipt PDF (M03 §3 `ReceiptView`).
 *
 * ## Why the PDF is fetched into a blob rather than iframed directly
 *
 * Pointing an `<iframe>` at the endpoint issues an *unauthenticated* request —
 * the browser does not attach the in-memory access token the API client holds.
 * Fetching it properly and rendering the blob keeps one auth path, and means the
 * same bytes serve preview, download and print without asking three times.
 *
 * ## Why it polls, with a ceiling
 *
 * Generation is asynchronous by design, so the endpoint answers `202` while the
 * document is being made. Polling is the honest handling of that: `404` would
 * tell the client to stop asking for something thirty seconds away. A permanent
 * failure (`409`) ends the loop — a client that kept asking for a document that
 * is never coming is worse than one that says so.
 */
export function ReceiptView({
  activityId,
  compact = false,
}: {
  activityId: string;
  /** Renders just the actions, for a screen that has its own layout. */
  compact?: boolean;
}) {
  const t = useT();
  const [state, setState] = useState<ReceiptState>('loading');
  const [url, setUrl] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState('loading');
    for (let attempt = 0; attempt < 12; attempt++) {
      // Via `fetchDocument`, which owns attaching the bearer token.
      //
      // This was a bare `fetch()` once already: the endpoint answered 401 every
      // time, 401 was not a handled status, so it fell through to "pending" and
      // the screen said "Preparing your receipt" forever for a receipt that was
      // ready. It was fixed here by hand — and then the *same* bug shipped again
      // on the activity detail screen, because each caller was left to remember
      // the header on its own. Two screens, one mistake, twice.
      //
      // Hence one helper. There is now a single place that knows a document
      // request needs authenticating, and no way to call it and forget.
      const res = await fetchDocument(payments.receiptPath(activityId));

      if (res.status === 200) {
        setUrl(URL.createObjectURL(await res.blob()));
        setState('ready');
        return;
      }
      // A 401 on the first go is usually a token that has just expired; one
      // refresh and retry, then treat it as a real failure rather than
      // pretending the document is still being made.
      if (res.status === 401) {
        if (attempt === 0 && (await refreshSession())) continue;
        setState('failed');
        return;
      }
      if (res.status === 409 || res.status === 404 || res.status === 403) {
        setState('failed');
        return;
      }
      setState('pending');
      await new Promise((r) => setTimeout(r, 900));
    }
    setState('pending');
  }, [activityId]);

  useEffect(() => {
    void load();
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
    // `url` is deliberately not a dependency: including it would revoke the
    // object this effect just created, on the very next render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  if (state === 'loading') {
    return compact ? (
      <Button block variant="outline" loading>
        {t('p.rv.loading')}
      </Button>
    ) : (
      <div className="aspect-[1/1.414] w-full animate-pulse rounded-xl bg-surface-2" aria-busy />
    );
  }

  if (state === 'pending') {
    return (
      <div className="rounded-xl border border-dashed border-border p-8 text-center">
        <FileText className="mx-auto h-10 w-10 animate-pulse text-muted" aria-hidden />
        <p className="mt-3 font-medium">{t('p.rv.preparing')}</p>
        <p className="mx-auto mt-1.5 max-w-sm text-sm text-muted">
          {t('p.rv.preparingBody')}
        </p>
        <Button className="mt-5" variant="outline" onClick={() => void load()}>
          {t('p.rv.again')}
        </Button>
      </div>
    );
  }

  if (state === 'failed' || !url) {
    return <ErrorState message={t('p.rv.failed')} />;
  }

  const filename = `finfusion-receipt-${activityId.split('-')[0]}.pdf`;

  /**
   * Share the PDF itself, not a link to it.
   *
   * Screen 16 asks for view / download / share. A link would be useless to the
   * recipient — the endpoint is authenticated, so anyone who followed it would
   * get a 401. `navigator.share` with the file attaches the actual document, and
   * where the browser cannot do that (most desktops) the button is simply not
   * offered rather than shown and then failing.
   */
  const canShare =
    typeof navigator !== 'undefined' &&
    typeof navigator.canShare === 'function' &&
    typeof navigator.share === 'function';

  const share = async () => {
    try {
      const blob = await (await fetch(url)).blob();
      const pdf = new File([blob], filename, { type: 'application/pdf' });
      if (navigator.canShare({ files: [pdf] })) {
        await navigator.share({ files: [pdf], title: t('p.rv.shareTitle') });
      }
    } catch {
      /* the user dismissed the sheet, or the browser refused — nothing to say */
    }
  };

  const actions = (
    <div className="flex gap-2">
      <a href={url} download={filename} className="flex-1">
        <Button block variant="outline">
          <Download className="h-4 w-4" aria-hidden /> {t('p.rv.download')}
        </Button>
      </a>
      <Button
        variant="outline"
        className="flex-1"
        onClick={() => window.open(url, '_blank', 'noopener')}
      >
        <Printer className="h-4 w-4" aria-hidden /> {t('p.rv.print')}
      </Button>
      {canShare && (
        <Button variant="outline" className="flex-1" onClick={() => void share()}>
          <Share2 className="h-4 w-4" aria-hidden /> {t('p.rv.share')}
        </Button>
      )}
    </div>
  );

  if (compact) return actions;

  return (
    <div className="space-y-4">
      {actions}
      <object
        data={url}
        type="application/pdf"
        className="aspect-[1/1.414] w-full rounded-xl border border-border"
        aria-label={t('p.rv.preview')}
      >
        {/* Some browsers refuse to embed PDFs. A link beats a blank rectangle
            that simply looks broken. */}
        <div className="grid h-full place-items-center p-8 text-center">
          <div>
            <p className="font-medium">{t('p.rv.noInline')}</p>
            <a href={url} download={filename} className="mt-2 inline-block text-primary underline">
              {t('p.rv.downloadInstead')}
            </a>
          </div>
        </div>
      </object>
    </div>
  );
}
