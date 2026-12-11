'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowRight, FileText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DocumentCapture, KycLoading, KycShell } from '@/components/kyc/kyc-parts';
import { useRequireAuth } from '@/hooks/use-require-auth';
import { documentSlots, fileKey, kycApi, rememberedIdType, useKyc, type IdType } from '@/lib/kyc';
import { useT } from '@/lib/i18n';

type SlotState = 'empty' | 'checking' | 'ok' | 'blurry';

/**
 * Web #10 — capture the document: front and back of a CNIC, or a passport's
 * photo page, plus proof of address for Tier 2. Each image is checked as it
 * arrives (the simulated reader answers blur/glare) and a blurry one is
 * retaken in place — the service supersedes the old upload, so a retake is
 * never a second document.
 */
export default function KycDocumentsPage() {
  const t = useT();
  const router = useRouter();
  const { ready } = useRequireAuth();
  const { view, error, reload } = useKyc();
  const [idType, setIdType] = useState<IdType>('cnic');
  const [state, setState] = useState<Record<string, SlotState>>({});
  const [fail, setFail] = useState<string | null>(null);

  useEffect(() => setIdType(rememberedIdType()), []);

  // What the server already holds counts: resuming shows finished slots as done.
  useEffect(() => {
    if (!view) return;
    const known: Record<string, SlotState> = {};
    for (const d of view.documents) known[d.docType] = d.qualityOk ? 'ok' : 'blurry';
    setState((prev) => ({ ...known, ...prev }));
  }, [view]);

  const slots = useMemo(() => (view ? documentSlots(view.targetTier, idType) : []), [view, idType]);

  if (!ready || (!view && !error)) return <KycShell step={1}><KycLoading /></KycShell>;
  if (!view) {
    return (
      <KycShell step={1}>
        <p className="text-sm text-muted">{t('s.kyc.err.noCase')}</p>
        <Link href="/kyc" className="mt-4 inline-block text-sm text-primary hover:underline">
          {t('s.kyc.start')}
        </Link>
      </KycShell>
    );
  }

  async function upload(docType: string, file: File) {
    if (!view) return;
    setFail(null);
    setState((s) => ({ ...s, [docType]: 'checking' }));
    try {
      const key = await fileKey(`web-${docType}`, file);
      const r = await kycApi.addDocument(view.id, docType, key);
      setState((s) => ({ ...s, [docType]: r.qualityOk ? 'ok' : 'blurry' }));
    } catch {
      setState((s) => ({ ...s, [docType]: 'empty' }));
      setFail(t('s.kyc.err.generic'));
    }
  }

  const label = (l: 'front' | 'back' | 'photoPage' | 'address') =>
    t(({ front: 's.kyc.doc.front', back: 's.kyc.doc.back', photoPage: 's.kyc.doc.photoPage', address: 's.kyc.doc.address' } as const)[l]);
  const ready2 = slots.filter((s) => s.required).every((s) => state[s.docType] === 'ok');
  const next = view.requirements?.requiresLiveness === false ? '/kyc/review' : '/kyc/selfie';

  return (
    <KycShell step={1}>
      <div className="space-y-6">
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <FileText className="h-5 w-5" aria-hidden />
          </span>
          <div>
            <h1 className="text-lg font-bold text-text">{t('s.kyc.doc.title')}</h1>
            <p className="text-sm text-muted">{t('s.kyc.doc.subtitle')}</p>
          </div>
        </div>
        <div className="grid gap-5 sm:grid-cols-2">
          {slots.map((s) => (
            <DocumentCapture
              key={s.docType}
              label={label(s.label)}
              state={state[s.docType] ?? 'empty'}
              onFile={(f) => void upload(s.docType, f)}
            />
          ))}
        </div>
        {fail && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {fail}
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <Link href="/kyc" className="text-sm text-muted hover:text-text hover:underline">
            {t('action.back')}
          </Link>
          <Button
            disabled={!ready2}
            onClick={() => {
              void reload();
              router.push(next);
            }}
          >
            {t('action.continue')} <ArrowRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
          </Button>
        </div>
        <p className="sr-only" aria-live="polite">
          {ready2 ? t('s.kyc.doc.ok') : ''}
        </p>
      </div>
    </KycShell>
  );
}

