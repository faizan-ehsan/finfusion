'use client';

import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { BadgeCheck, Camera, CheckCircle2, AlertTriangle, ShieldQuestion, Loader2 } from 'lucide-react';
import { Logo } from '@/components/ui/logo';
import { ThemeToggle } from '@/components/ui/theme-toggle';
import { LanguageToggle } from '@/components/ui/language-toggle';
import { Stepper } from '@/components/ui/stepper';
import { Button } from '@/components/ui/button';
import { useT, type MessageKey } from '@/lib/i18n';
import { useFmt } from '@/lib/use-fmt';
import { cn } from '@/lib/cn';
import type { KycTier } from '@/lib/kyc';

/** The wizard's frame: brand, language and theme, the four steps, and the sandbox note. */
export function KycShell({ step, children }: { step: 0 | 1 | 2 | 3; children: React.ReactNode }) {
  const t = useT();
  const steps = [t('s.kyc.steps.start'), t('s.kyc.steps.documents'), t('s.kyc.steps.selfie'), t('s.kyc.steps.review')];
  return (
    <div className="mx-auto max-w-xl px-4 py-8">
      <header className="flex items-center justify-between gap-3">
        <Link href="/home" aria-label="FinFusion">
          <Logo />
        </Link>
        <div className="flex items-center gap-2">
          <LanguageToggle />
          <ThemeToggle />
        </div>
      </header>
      <div className="mt-8">
        <Stepper steps={steps} current={step} />
      </div>
      <div className="mt-8 rounded-lg border border-border bg-surface p-6 shadow-e1">{children}</div>
      <p className="mt-4 text-center text-xs text-muted">{t('s.kyc.sandbox')}</p>
    </div>
  );
}

/** TierBadge — a tier's name with the verified mark once it is reached. */
export function TierBadge({ tier, reached = true }: { tier: KycTier; reached?: boolean }) {
  const t = useT();
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold',
        reached ? 'bg-success/12 text-success' : 'bg-surface-2 text-muted',
      )}
    >
      {reached ? <BadgeCheck className="h-3.5 w-3.5" aria-hidden /> : <ShieldQuestion className="h-3.5 w-3.5" aria-hidden />}
      {t(`s.tier.${tier}` as MessageKey)}
    </span>
  );
}

/** USD minor units as "$1,000", in the reader's digits (Western in both languages). */
export function useUsd() {
  const f = useFmt();
  return (minor: number) => `$${f.number(Math.round(minor / 100))}`;
}

/**
 * DocumentCapture (web #10): one side of a document — camera on a phone, a file
 * on a desktop — with the guide frame, the check's answer, and retake.
 *
 * `capture="environment"` asks a phone for the rear camera; a desktop browser
 * ignores it and opens the file picker. The image is previewed from memory and
 * never uploaded (see `fileKey`).
 */
export function DocumentCapture({
  label,
  onFile,
  state,
}: {
  label: string;
  onFile: (file: File) => void;
  state: 'empty' | 'checking' | 'ok' | 'blurry';
}) {
  const t = useT();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);

  function pick(file: File | undefined) {
    if (!file) return;
    if (preview) URL.revokeObjectURL(preview);
    setPreview(URL.createObjectURL(file));
    onFile(file);
  }

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-text">{label}</p>
      <button
        type="button"
        onClick={() => input.current?.click()}
        className={cn(
          'relative grid aspect-[1.586] w-full place-items-center overflow-hidden rounded-lg border-2 border-dashed bg-surface-2 transition-colors',
          state === 'ok' ? 'border-success/60' : state === 'blurry' ? 'border-warning/70' : 'border-border hover:border-primary/50',
        )}
        aria-describedby={`${id}-state`}
      >
        {preview ? (
          <img src={preview} alt="" className="absolute inset-0 h-full w-full object-cover" />
        ) : (
          <span className="flex flex-col items-center gap-2 text-sm text-muted">
            <Camera className="h-7 w-7" aria-hidden />
            {t('s.kyc.doc.choose')}
          </span>
        )}
        {/* The guide frame: a card's proportions, inset, so the corners land inside. */}
        <span aria-hidden className="pointer-events-none absolute inset-[8%] rounded-md border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.25)]" />
        {!preview && <span className="sr-only">{t('s.kyc.doc.guide')}</span>}
        {state === 'checking' && (
          <span className="absolute inset-0 grid place-items-center bg-black/40 text-sm font-medium text-white">
            <span className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {t('s.kyc.doc.checking')}
            </span>
          </span>
        )}
      </button>
      <input
        ref={input}
        type="file"
        accept="image/*,application/pdf"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => pick(e.target.files?.[0])}
      />
      <div id={`${id}-state`} aria-live="polite" className="min-h-5 text-sm">
        {state === 'ok' && (
          <span className="flex items-center gap-1.5 text-success">
            <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('s.kyc.doc.ok')}
          </span>
        )}
        {state === 'blurry' && (
          <span className="flex items-start gap-1.5 text-warning">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> {t('s.kyc.doc.blurry')}
          </span>
        )}
      </div>
      {preview && state !== 'checking' && (
        <Button type="button" variant="ghost" size="sm" onClick={() => input.current?.click()}>
          {t('s.kyc.doc.retake')}
        </Button>
      )}
    </div>
  );
}

/**
 * LivenessCheck (web #11): a guided selfie with the face oval, tips read out in
 * the reader's language, and retake. `capture="user"` opens the front camera on
 * a phone.
 */
export function LivenessCheck({
  onFile,
  state,
}: {
  onFile: (file: File) => void;
  state: 'empty' | 'checking' | 'pass' | 'fail';
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);

  function pick(file: File | undefined) {
    if (!file) return;
    if (preview) URL.revokeObjectURL(preview);
    setPreview(URL.createObjectURL(file));
    onFile(file);
  }

  return (
    <div className="space-y-4">
      <div className="relative mx-auto grid aspect-square w-56 place-items-center overflow-hidden rounded-full bg-surface-2">
        {preview ? (
          <img src={preview} alt="" className="absolute inset-0 h-full w-full object-cover" />
        ) : (
          <Camera className="h-10 w-10 text-muted" aria-hidden />
        )}
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-[10%] rounded-[50%] border-[3px]',
            state === 'pass' ? 'border-success' : state === 'fail' ? 'border-warning' : 'border-white/80',
          )}
        />
        {state === 'checking' && (
          <span className="absolute inset-0 grid place-items-center bg-black/40">
            <Loader2 className="h-6 w-6 animate-spin text-white" aria-hidden />
          </span>
        )}
      </div>
      <ul className="space-y-1 text-sm text-muted">
        <li>• {t('s.kyc.selfie.tip1')}</li>
        <li>• {t('s.kyc.selfie.tip2')}</li>
        <li>• {t('s.kyc.selfie.tip3')}</li>
      </ul>
      <div aria-live="polite" className="min-h-5 text-sm">
        {state === 'checking' && <span className="text-muted">{t('s.kyc.selfie.checking')}</span>}
        {state === 'pass' && (
          <span className="flex items-center gap-1.5 text-success">
            <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('s.kyc.selfie.pass')}
          </span>
        )}
        {state === 'fail' && (
          <span className="flex items-start gap-1.5 text-warning">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> {t('s.kyc.selfie.fail')}
          </span>
        )}
      </div>
      <Button
        type="button"
        block
        variant={state === 'pass' ? 'outline' : 'primary'}
        disabled={state === 'checking'}
        onClick={() => input.current?.click()}
      >
        <Camera className="h-4 w-4" aria-hidden /> {preview ? t('s.kyc.selfie.retake') : t('s.kyc.selfie.take')}
      </Button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        capture="user"
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => pick(e.target.files?.[0])}
      />
    </div>
  );
}

export function KycLoading() {
  return (
    <div className="grid min-h-[40vh] place-items-center">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-primary" />
    </div>
  );
}
