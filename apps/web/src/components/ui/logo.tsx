import { cn } from '@/lib/cn';

/** FinFusion wordmark + glyph. Gradient "F" in a rounded tile. */
export function Logo({ className, showText = true }: { className?: string; showText?: boolean }) {
  return (
    <span className={cn('inline-flex items-center gap-2.5', className)}>
      <span
        className="grid h-9 w-9 place-items-center rounded-lg text-lg font-bold text-white shadow-e1"
        style={{ background: 'linear-gradient(135deg, var(--color-primary), var(--color-demo))' }}
        aria-hidden
      >
        F
      </span>
      {showText && <span className="text-lg font-semibold tracking-tight text-text">FinFusion</span>}
    </span>
  );
}
