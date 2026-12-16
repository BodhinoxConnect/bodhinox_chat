'use client';

/**
 * A question's choices as one grouped list (rows divided by hairlines, as iOS Settings): each row a drawn
 * radio ring, its label and help, and what the choice reveals opening inside the row while it is chosen.
 * Native radios underneath (keyboard arrows, one focus ring that follows the keyboard). Used by the
 * Instagram guided setups, Store site › Shop access and the Ads choices.
 */

import { useId, type ComponentType, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

export function ChoiceList({ label, field, className, children }: {
  label: string;
  /** Marks the list for a form that scrolls to or previews a field. */
  field?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div role="radiogroup" aria-label={label} data-field={field}
      className={cn('divide-border/60 border-border/70 bg-background divide-y overflow-hidden rounded-xl border', className)}>
      {children}
    </div>
  );
}

export function ChoiceRow({ name, value, checked, label, help, icon: Icon, disabled, onChoose, children, testId }: {
  name: string;
  value: string;
  checked: boolean;
  label: ReactNode;
  help?: ReactNode;
  /** A small icon before the label (the Ads goals). */
  icon?: ComponentType<{ className?: string }>;
  disabled?: boolean;
  onChoose: () => void;
  /** Shown inside the row while it is chosen. */
  children?: ReactNode;
  testId?: string;
}) {
  const id = `${useId()}-${value}`;
  return (
    <div className={cn('transition-colors', checked && 'bg-primary/[0.04]')} data-testid={testId}>
      <label htmlFor={id} className={cn('flex min-h-12 items-start gap-3 px-3.5 py-3 text-sm transition-colors',
        disabled ? 'cursor-default opacity-60' : 'hover:bg-muted/40 cursor-pointer')}>
        <input id={id} type="radio" name={name} value={value} checked={checked} disabled={disabled} onChange={onChoose} className="peer sr-only" />
        {/* The radio drawn here: a ring, filled with a white dot when chosen. */}
        <span aria-hidden className={cn(
          'mt-px flex size-[18px] shrink-0 items-center justify-center rounded-full border-2 transition-colors',
          'peer-focus-visible:outline-primary peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2',
          checked ? 'border-primary bg-primary' : 'border-muted-foreground/40 bg-background',
        )}>
          {checked && <span className="size-1.5 rounded-full bg-white" />}
        </span>
        {Icon && <Icon className="text-primary mt-px size-[18px] shrink-0" aria-hidden />}
        <span className="min-w-0">
          <span className="text-foreground block font-medium">{label}</span>
          {help && <span className="text-muted-foreground mt-0.5 block text-xs">{help}</span>}
        </span>
      </label>
      {checked && children && <div className="px-3.5 pb-3.5">{children}</div>}
    </div>
  );
}
