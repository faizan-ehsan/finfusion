'use client';

import { useMemo } from 'react';
import { encodeQr, qrToSvgPath } from '@/lib/qr';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/**
 * Renders a QR code as SVG (M03 §2 "my QR", §3 `QrDisplay`).
 *
 * SVG rather than canvas: it stays sharp when someone zooms or prints, it needs
 * no ref/effect dance, and it renders identically on the server — so the code is
 * in the HTML rather than appearing a frame later.
 */
export function QrDisplay({
  value,
  size = 232,
  label,
  className,
}: {
  value: string;
  /** Rendered pixel size. The module grid scales to fit. */
  size?: number;
  /** Announced to screen readers in place of the pattern itself. */
  label?: string;
  className?: string;
}) {
  const t = useT();
  const { path, modules, error } = useMemo(() => {
    try {
      const code = encodeQr(value);
      return { path: qrToSvgPath(code), modules: code.size, error: null as string | null };
    } catch (e) {
      return { path: '', modules: 0, error: (e as Error).message };
    }
  }, [value]);

  if (error) {
    return (
      <div
        className={cn(
          'flex items-center justify-center rounded-lg border border-dashed p-6 text-center text-sm text-muted',
          className,
        )}
        style={{ width: size, height: size }}
      >
        {t('p.qr.tooLong')}
      </div>
    );
  }

  return (
    <div className={cn('inline-block rounded-lg bg-white p-3 shadow-e1', className)}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${modules} ${modules}`}
        role="img"
        aria-label={label ?? t('p.qr.for', { value })}
        shapeRendering="crispEdges"
      >
        {/* The light background is drawn explicitly rather than left transparent:
            a QR on a dark surface with transparent gaps does not scan, and dark
            mode would otherwise invert it. */}
        <rect width={modules} height={modules} fill="#ffffff" />
        <path d={path} fill="#000000" />
      </svg>
    </div>
  );
}
