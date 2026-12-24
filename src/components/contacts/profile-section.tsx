import { Children, type ReactNode } from 'react';

import { GROUP_SURFACE, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { groupedControl } from '@/components/ui/grouped-list';
import { cn } from '@/lib/utils';

// The building blocks of the contact page (contact-profile.tsx): a title above one white group of
// rows, a label-and-value row, a line with a rail for the two activity lists, and the small
// window its questions are asked in.

/** A title (with at most one action) above one group of rows. */
export function ProfileSection({ id, title, hint, action, area, children }: {
  id: string;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  /** Its data-support-area (areas.ts). */
  area?: string;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0" aria-labelledby={id} data-support-area={area}>
      <div className="mb-2 flex items-baseline justify-between gap-3 px-4">
        <div className="min-w-0">
          <h2 id={id} className="text-headline text-foreground">{title}</h2>
          {hint ? <p className="text-footnote text-muted-foreground">{hint}</p> : null}
        </div>
        {action}
      </div>
      <div data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'overflow-hidden')}>{children}</div>
    </section>
  );
}

/** A field with no box of its own: it shows where it is on hover, and one ring while it is typed in. */
export const ROW_CONTROL = cn(
  groupedControl,
  '-mx-2 h-9 w-[calc(100%+1rem)] rounded-[8px] px-2 text-[15px] text-foreground md:text-[15px] hover:bg-muted/60! read-only:hover:bg-transparent! focus-visible:hover:bg-transparent!',
);

/** The label at the start, its value beside it. */
export function FieldRow({ htmlFor, label, error, errorId, children }: { htmlFor: string; label: ReactNode; error?: ReactNode; errorId?: string; children: ReactNode }) {
  return (
    <div className={cn(ROW_HAIRLINE, 'px-4 py-1')}>
      <div className="grid min-h-10 grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-3 @lg:gap-x-4 @lg:grid-cols-[9rem_minmax(0,1fr)]">
        <label htmlFor={htmlFor} className="text-[13px] leading-tight text-muted-foreground [overflow-wrap:anywhere]">{label}</label>
        <div className="min-w-0">{children}</div>
      </div>
      {error ? <p id={errorId} role="alert" className="ps-[6.25rem] pb-1.5 text-footnote font-medium text-destructive @lg:ps-40">{error}</p> : null}
    </div>
  );
}

/** What a group says when it has nothing to list. */
export function EmptyLine({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5">
      <p className="text-subhead text-muted-foreground">{children}</p>
      {action}
    </div>
  );
}

/** The last row of a list that has more to show. */
export function MoreRow({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className="flex min-h-11 w-full items-center border-t border-separator px-4 text-start text-[15px] text-primary transition-colors duration-(--motion-fast) outline-none hover:bg-muted/60 focus-visible:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset active:bg-muted disabled:opacity-60">
      {children}
    </button>
  );
}

/** One thing that happened: its icon on a rail that runs down to the next one, the words, the time. */
export function ActivityRow({ icon, text, when, ...props }: { icon: ReactNode; text: ReactNode; when: ReactNode } & { 'data-call-line'?: string }) {
  return (
    <li {...props} className="relative flex items-start gap-3 pb-4 not-last:before:absolute not-last:before:start-3.5 not-last:before:top-8 not-last:before:bottom-1 not-last:before:w-px not-last:before:bg-separator last:pb-0">
      <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">{icon}</span>
      <div className="min-w-0 pt-1">
        <p className="text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]">{text}</p>
        <small className="block text-xs text-muted-foreground">{when}</small>
      </div>
    </li>
  );
}

/**
 * A question asked the way macOS 27 asks it: a picture of what it is about, the question, what it means, and
 * the answers. Give the main answer first and the way out last.
 */
export function AskWindow({ open, onOpenChange, picture, title, text, note, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  picture: ReactNode;
  title: ReactNode;
  text: ReactNode;
  note?: ReactNode;
  children: ReactNode;
}) {
  // Two answers sit side by side with the main one at the end; three are stacked with it on top.
  const answers = Children.toArray(children);
  const stacked = answers.length > 2;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Where an answer deletes or records something, the way out (data-ask-cancel) has the focus, so Enter does nothing. */}
      <DialogContent showCloseButton={false} initialFocus={() => document.querySelector<HTMLElement>('[data-ask-cancel]') ?? true} className="gap-5 p-4 sm:max-w-[320px]">
        <div className="flex flex-col items-start gap-1.5 px-1 pt-1 text-start">
          <span aria-hidden className="mb-2 flex">{picture}</span>
          <DialogTitle className="text-[17px] leading-snug font-semibold text-balance [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription className="text-[13px] leading-[18px] text-pretty [overflow-wrap:anywhere]">{text}</DialogDescription>
          {note ? <p className="text-xs text-pretty text-muted-foreground">{note}</p> : null}
        </div>
        <div className={cn('flex gap-2 [&_[data-slot=button]]:h-10', stacked ? 'flex-col' : '[&_[data-slot=button]]:min-w-0 [&_[data-slot=button]]:flex-1')}>
          {stacked ? answers : answers.reverse()}
        </div>
      </DialogContent>
    </Dialog>
  );
}
