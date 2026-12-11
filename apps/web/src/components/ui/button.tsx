'use client';

import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/cn';

const button = cva(
  'inline-flex items-center justify-center gap-2 rounded-md font-semibold transition-all duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ' +
    'active:scale-[0.97] disabled:pointer-events-none disabled:opacity-60 focus-visible:outline-none',
  {
    variants: {
      variant: {
        primary:
          'bg-primary text-primary-fg shadow-e1 hover:brightness-110 hover:shadow-glow',
        gradient:
          'bg-gradient-brand text-white shadow-e1 hover:shadow-glow hover:brightness-105',
        accent: 'bg-gradient-gold text-accent-fg shadow-e1 hover:brightness-105 hover:shadow-e2',
        secondary: 'bg-surface-2 text-text hover:bg-border',
        outline: 'border border-border bg-transparent text-text hover:bg-surface-2',
        ghost: 'bg-transparent text-text hover:bg-surface-2',
        destructive: 'bg-danger text-white hover:brightness-110',
        link: 'bg-transparent text-primary underline-offset-4 hover:underline',
      },
      size: {
        sm: 'h-9 px-3 text-sm',
        md: 'h-11 px-5 text-sm',
        lg: 'h-12 px-6 text-base',
        icon: 'h-10 w-10',
      },
      block: { true: 'w-full' },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof button> {
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, block, loading, children, disabled, ...props }, ref) => (
    <button
      ref={ref}
      className={cn(button({ variant, size, block }), className)}
      disabled={disabled || loading}
      {...props}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';
