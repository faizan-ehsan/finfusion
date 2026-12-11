'use client';

import { useState } from 'react';
import { Download, Printer, Copy, Check, LifeBuoy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';

/**
 * RecoveryCodesCard (web #6): the ten one-time codes, shown once.
 *
 * "Force download/print recovery codes" (screens doc #6) is enforced the only
 * honest way a page can: the "I have saved my codes" button stays disabled
 * until the codes have been downloaded, printed or copied at least once. The
 * codes are never written to storage or a URL — they live in the parent's
 * state and are gone when it unmounts.
 */
export function RecoveryCodesCard({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const t = useT();
  const [kept, setKept] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = `${t('a.recovery.fileHeader')}\n\n${codes.join('\n')}\n`;

  function download() {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'finfusion-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setKept(true);
  }

  function print() {
    // No `noopener`: with it `window.open` returns null, and this is a blank
    // page of our own making, not a third-party URL.
    const w = window.open('', '_blank', 'width=480,height=640');
    if (w) {
      const pre = w.document.createElement('pre');
      pre.style.font = '16px/1.8 ui-monospace, monospace';
      pre.textContent = text;
      w.document.body.appendChild(pre);
      w.print();
    }
    setKept(true);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setKept(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refused: download and print still work */
    }
  }

  return (
    <section className="space-y-4 rounded-lg border border-warning/40 bg-warning/8 p-5" aria-labelledby="rc-title">
      <div className="flex items-start gap-3">
        <LifeBuoy className="mt-0.5 h-5 w-5 shrink-0 text-warning" aria-hidden />
        <div>
          <h2 id="rc-title" className="font-semibold text-text">
            {t('a.recovery.title')}
          </h2>
          <p className="mt-1 text-sm text-muted">{t('a.recovery.body')}</p>
        </div>
      </div>
      <ol className="grid grid-cols-2 gap-2 rounded-md bg-surface p-4 font-mono text-sm text-text" dir="ltr">
        {codes.map((c) => (
          <li key={c} className="tracking-wider">
            {c}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={download}>
          <Download className="h-4 w-4" aria-hidden /> {t('a.recovery.download')}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={print}>
          <Printer className="h-4 w-4" aria-hidden /> {t('a.recovery.print')}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={copy}>
          {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
          {copied ? t('a.recovery.copied') : t('a.recovery.copy')}
        </Button>
      </div>
      <Button type="button" block disabled={!kept} onClick={onDone}>
        {t('a.recovery.saved')}
      </Button>
      {!kept && <p className="text-center text-xs text-muted">{t('a.recovery.mustSave')}</p>}
    </section>
  );
}
