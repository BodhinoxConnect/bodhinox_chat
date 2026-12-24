"use client";

/** Something above the orders needs a decision: one quiet line that says what and how many, opened on request. */

import { useState, type ReactNode } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

export function AttentionRow({ id, icon: Icon, title, description, area, children }: {
  id: string;
  icon: LucideIcon;
  title: string;
  description: string;
  /** The help area this row belongs to. */
  area: string;
  /** The items, as list rows. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="rounded-2xl bg-muted/60" aria-labelledby={`${id}-title`} data-support-area={area}>
      <h2>
        <button type="button" id={`${id}-title`} aria-expanded={open} aria-controls={`${id}-list`} onClick={() => setOpen((o) => !o)}
          className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-2xl px-4 py-2 text-start text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Icon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span className="min-w-0 flex-1">{title}</span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-150", open && "rotate-180")} aria-hidden />
        </button>
      </h2>
      {open && (
        <div id={`${id}-list`} className="px-4 pb-2">
          <p className="pb-1 text-xs text-muted-foreground">{description}</p>
          <ul className="divide-y divide-separator">{children}</ul>
        </div>
      )}
    </section>
  );
}
