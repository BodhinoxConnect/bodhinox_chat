'use client';

/**
 * The body of a stepped ads window (Add ad, Add lead form): the step on the left, what people will see on
 * the right. From lg up they are two full-height panes and only the step scrolls; below that they follow
 * each other in one scroller.
 */

import type { ReactNode, RefObject } from 'react';

import { cn } from '@/lib/utils';

/** A phone drawn in the preview pane: as tall as the pane allows there, its own shape below lg. */
export const PANE_PHONE = 'mx-auto w-[280px] lg:aspect-auto lg:h-full lg:max-h-[518px] lg:w-[248px]';

/** Shows a new step from its top and moves the focus to it. */
export function showStep(body: HTMLDivElement | null) {
  for (const el of [body, body?.parentElement]) el?.scrollTo({ top: 0 });
  body?.focus({ preventScroll: true });
}

export function StepPanes({ bodyRef, label, preview, supportArea, testId, previewOnPhone = true, children }: {
  bodyRef: RefObject<HTMLDivElement | null>;
  /** The step's name. */
  label: string;
  preview: ReactNode;
  supportArea?: string;
  testId?: string;
  /** Below lg the preview adds length: leave it out where it says little yet. */
  previewOnPhone?: boolean;
  /** The step. It can grow to the pane's height, and lays out by its own width (@container). */
  children: ReactNode;
}) {
  return (
    <div className="min-h-0 flex-1 max-lg:overflow-x-hidden max-lg:overflow-y-auto lg:flex">
      <div ref={bodyRef} tabIndex={-1} role="group" aria-label={label}
        className="slim-scroll min-w-0 p-4 outline-none sm:p-5 lg:flex lg:flex-1 lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto">
        <div className="@container flex shrink-0 grow flex-col">{children}</div>
      </div>
      <aside data-support-area={supportArea} data-testid={testId}
        className={cn('p-4 sm:p-5 lg:w-72 lg:shrink-0 lg:border-s lg:border-separator lg:bg-muted/40', !previewOnPhone && 'max-lg:hidden')}>
        {preview}
      </aside>
    </div>
  );
}
