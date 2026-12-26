'use client';

/**
 * A stepped ads window (Add ad, Add lead form): the step on the left, what people will see on the right.
 * From lg up the preview is a column as tall as the window, beside the header and footer too, so a whole
 * phone fits, and only the step scrolls; below that the two follow each other in one scroller.
 */

import type { ReactNode, RefObject } from 'react';

import { cn } from '@/lib/utils';

/** The window's own width: wider than other sheets on a small laptop, so the steps keep their names beside the preview. */
export const STEP_WINDOW = 'data-[side=left]:lg:w-[calc(100%-5rem)] data-[side=right]:lg:w-[calc(100%-5rem)]';
/** The space a phone gets in the preview column: what the column has left, up to the whole phone. */
export const PANE_PHONE_SPACE = 'lg:max-h-[519px] lg:min-h-0 lg:flex-1 lg:[container-type:size]';
/** The phone in it. Only its width changes (narrower in a short window), so it always keeps an iPhone's shape. */
export const PANE_PHONE = 'mx-auto w-[280px] lg:w-[min(248px,47.79cqh)]';

/** Shows a new step from its top and moves the focus to it. */
export function showStep(body: HTMLDivElement | null) {
  for (const el of [body, body?.parentElement]) el?.scrollTo({ top: 0 });
  body?.focus({ preventScroll: true });
}

export function StepPanes({ header, footer, bodyRef, label, preview, supportArea, testId, previewOnPhone = true, children }: {
  header: ReactNode;
  footer: ReactNode;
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
    <div className="flex min-h-0 flex-1 flex-col lg:grid lg:grid-cols-[minmax(0,1fr)_18rem] lg:grid-rows-[auto_minmax(0,1fr)_auto]">
      {header}
      <div className="min-h-0 flex-1 max-lg:overflow-x-hidden max-lg:overflow-y-auto lg:contents">
        <div ref={bodyRef} tabIndex={-1} role="group" aria-label={label}
          className="slim-scroll min-w-0 p-4 outline-none sm:p-5 lg:flex lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto">
          <div className="@container flex shrink-0 grow flex-col">{children}</div>
        </div>
        {/* Its first row stands beside the window's close button. */}
        <aside data-support-area={supportArea} data-testid={testId}
          className={cn('p-4 sm:p-5 lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:min-h-0 lg:rounded-e-sheet lg:border-s lg:border-separator lg:bg-muted/40 lg:pt-3', !previewOnPhone && 'max-lg:hidden')}>
          {preview}
        </aside>
      </div>
      {footer}
    </div>
  );
}
