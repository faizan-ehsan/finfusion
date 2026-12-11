'use client';

import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  error?: string | null;
  hint?: string;
  leftIcon?: ReactNode;
  rightSlot?: ReactNode;
}

export const Field = forwardRef<HTMLInputElement, FieldProps>(
  ({ label, error, hint, leftIcon, rightSlot, className, id, ...props }, ref) => {
    const autoId = useId();
    const fieldId = id ?? autoId;
    return (
      <div className="space-y-1.5">
        {label && (
          <label htmlFor={fieldId} className="block text-sm font-medium text-text">
            {label}
          </label>
        )}
        <div
          className={cn(
            'flex items-center gap-2 rounded-lg border bg-surface px-3 transition-all duration-200',
            'hover:border-muted/50 focus-within:border-primary focus-within:ring-4 focus-within:ring-primary/12',
            error ? 'border-danger' : 'border-border',
          )}
        >
          {leftIcon && <span className="text-muted">{leftIcon}</span>}
          <input
            ref={ref}
            id={fieldId}
            aria-invalid={!!error}
            aria-describedby={error ? `${fieldId}-err` : hint ? `${fieldId}-hint` : undefined}
            className={cn(
              'h-11 w-full bg-transparent text-sm text-text outline-none placeholder:text-muted',
              className,
            )}
            {...props}
          />
          {rightSlot}
        </div>
        {error ? (
          <p id={`${fieldId}-err`} className="text-xs text-danger" role="alert">
            {error}
          </p>
        ) : hint ? (
          <p id={`${fieldId}-hint`} className="text-xs text-muted">
            {hint}
          </p>
        ) : null}
      </div>
    );
  },
);
Field.displayName = 'Field';
