'use client';

import { useRef, type ClipboardEvent, type KeyboardEvent } from 'react';
import { cn } from '@/lib/cn';
import { useT } from '@/lib/i18n';

/** Accessible 6-digit OTP input with paste + arrow-key support. */
export function OtpInput({
  value,
  onChange,
  length = 6,
  error,
}: {
  value: string;
  onChange: (v: string) => void;
  length?: number;
  error?: boolean;
}) {
  const t = useT();
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = value.padEnd(length, ' ').slice(0, length).split('');

  function setDigit(i: number, d: string) {
    const clean = d.replace(/\D/g, '').slice(-1);
    const next = value.split('');
    next[i] = clean;
    onChange(next.join('').slice(0, length).trim());
    if (clean && i < length - 1) refs.current[i + 1]?.focus();
  }

  function onKey(i: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Backspace' && !digits[i]?.trim() && i > 0) refs.current[i - 1]?.focus();
    if (e.key === 'ArrowLeft' && i > 0) refs.current[i - 1]?.focus();
    if (e.key === 'ArrowRight' && i < length - 1) refs.current[i + 1]?.focus();
  }

  function onPaste(e: ClipboardEvent<HTMLInputElement>) {
    e.preventDefault();
    const text = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
    if (text) {
      onChange(text);
      refs.current[Math.min(text.length, length - 1)]?.focus();
    }
  }

  /*
   * `dir="ltr"` always. A code is a number, read left to right in Urdu as in
   * English; without it the row mirrors in an RTL page, the first digit lands
   * in the right-hand box and focus advances leftwards, so a pasted 123456
   * reads 654321 on screen. The labels are translated (Phase 0–7 audit).
   */
  return (
    <div className="flex justify-between gap-2" role="group" aria-label={t('a.otpInput.group')} dir="ltr">
      {Array.from({ length }).map((_, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          maxLength={1}
          value={digits[i]?.trim() ?? ''}
          onChange={(e) => setDigit(i, e.target.value)}
          onKeyDown={(e) => onKey(i, e)}
          onPaste={onPaste}
          aria-label={t('a.otpInput.digit', { n: i + 1, total: length })}
          className={cn(
            'h-14 w-full rounded-md border bg-surface text-center text-xl font-semibold text-text outline-none transition-all',
            'focus:border-primary focus:ring-2 focus:ring-primary/20',
            error ? 'border-danger' : 'border-border',
          )}
        />
      ))}
    </div>
  );
}
