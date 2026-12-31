import Link from 'next/link';
import type { ReactNode } from 'react';
import { ChevronRight, MoreHorizontal, Trash2 } from 'lucide-react';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

// The rows of Contacts > Segments, Lists, Tags and Fields: one white group each, the whole row opens the
// thing, its size sits at the end, and its other actions wait under "...".

export function ManageGroup({ children, ...rest }: { children: ReactNode }) {
  return <ul data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'overflow-hidden')} {...rest}>{children}</ul>;
}

/** On a phone a long name takes a second line instead of being cut. */
const NAME = 'block max-w-full truncate text-start text-[15px] font-semibold text-foreground max-sm:line-clamp-2 max-sm:whitespace-normal';
/** The hit area of the name covers the whole row. */
const OPEN = 'rounded-sm outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset';

export function ManageRow({ select, icon, name, title, href, onOpen, detail, value, phoneValue, menuLabel, menu, ...rest }: {
  /** A tick box at the start of the row, for changing many at once. */
  select?: ReactNode;
  icon: ReactNode;
  name: ReactNode;
  /** The whole name, for a pointer resting on a cut one. */
  title: string;
  /** Where the row leads, or what a click on it does; with neither it only shows. */
  href?: string;
  onOpen?: () => void;
  detail?: ReactNode;
  /** How many people it holds. */
  value?: ReactNode;
  /** On a phone the value goes under the detail instead of beside the name. */
  phoneValue?: boolean;
  menuLabel?: string;
  /** The items of its "..." menu. */
  menu?: ReactNode;
}) {
  return (
    <li
      className={cn(
        'group/row relative flex min-h-13 min-w-0 items-center gap-3 px-4 py-2.5 transition-colors duration-150',
        // The line starts at the name, like the lists of the Mac.
        'not-first:before:absolute not-first:before:end-0 not-first:before:top-0 not-first:before:h-px not-first:before:bg-separator',
        select ? 'not-first:before:start-19' : 'not-first:before:start-12',
        (href || onOpen) && 'hover:bg-muted/60 active:bg-muted',
      )}
      {...rest}
    >
      {select && <label className="relative z-1 -my-2.5 -ms-4 -me-3 grid h-13 w-11 shrink-0 cursor-pointer place-items-center">{select}</label>}
      <span aria-hidden className="grid size-5 shrink-0 place-items-center text-primary [&_svg]:size-[18px]">{icon}</span>
      <div className="min-w-0 flex-1">
        {href ? <Link href={href} title={title} className={cn(NAME, OPEN)}>{name}</Link>
          : onOpen ? <button type="button" title={title} onClick={onOpen} className={cn(NAME, OPEN, 'cursor-pointer')}>{name}</button>
            : <span title={title} className={NAME}>{name}</span>}
        {detail}
        {phoneValue && <p className="text-[13px] text-muted-foreground tabular-nums sm:hidden">{value}</p>}
      </div>
      {value != null && <p className={cn('shrink-0 text-end text-[13px] text-muted-foreground tabular-nums', phoneValue && 'max-sm:hidden')}>{value}</p>}
      {menu && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon-sm" aria-label={menuLabel}
                className="relative z-1 -mx-1 shrink-0 text-muted-foreground transition-opacity duration-150 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100" />
            }
          >
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="bg-popover border-border min-w-48">{menu}</DropdownMenuContent>
        </DropdownMenu>
      )}
      {href && <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60 max-sm:hidden rtl:-scale-x-100" />}
    </li>
  );
}

/** A size in words, its number a little stronger: "24 people". */
export function PeopleCount({ count, unit }: { count: string; unit: string }) {
  return <><strong className="text-[15px] font-semibold text-foreground">{count}</strong> <span className="max-sm:sr-only">{unit}</span></>;
}

/** The picture of a delete question. */
export function DeletePicture() {
  return <span className="flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive"><Trash2 className="size-5" /></span>;
}
