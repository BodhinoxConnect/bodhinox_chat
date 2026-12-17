"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { SlidersHorizontal, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export type FilterChip = { key: string; label: string; clear: () => void };

/**
 * The shop lists' one Filters button (Orders, Payments, Products, Reviews): every filter sits in its panel,
 * the button counts what is picked, and FilterChips shows the picks under the bar.
 */
export function FiltersPanel({ count, onClear, children }: { count: number; onClear: () => void; children: ReactNode }) {
  const tf = useTranslations("Commerce.filters");
  return (
    <Popover>
      <PopoverTrigger render={<Button type="button" variant="outline" className="min-h-11 shrink-0 rounded-full sm:min-h-9" />}
        aria-label={count > 0 ? `${tf("title")} (${count})` : tf("title")}>
        <SlidersHorizontal className="h-4 w-4" aria-hidden /> {tf("title")}
        {count > 0 && <span className="ml-1 rounded-full bg-primary px-1.5 text-xs font-semibold tabular-nums text-primary-foreground">{count}</span>}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(20rem,calc(100vw-1.5rem))] gap-3 rounded-xl p-3">
        <p className="text-sm font-semibold text-foreground">{tf("title")}</p>
        {children}
        {count > 0 && <Button type="button" variant="ghost" size="sm" className="self-start" onClick={onClear}>{tf("clear")}</Button>}
      </PopoverContent>
    </Popover>
  );
}

/** One labelled field of a Filters panel. */
export function FilterField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

/** What a Filters panel picked, each one removable, plus Clear filters when there are several. */
export function FilterChips({ chips, onClearAll }: { chips: FilterChip[]; onClearAll: () => void }) {
  const tf = useTranslations("Commerce.filters");
  if (chips.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chips.map((chip) => (
        <button key={chip.key} type="button" onClick={chip.clear} aria-label={tf("remove", { name: chip.label })}
          className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-full bg-primary/10 px-3 text-[13px] font-semibold text-primary transition-colors duration-150 hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:min-h-11">
          <span className="truncate">{chip.label}</span>
          <X className="size-3.5 shrink-0" aria-hidden />
        </button>
      ))}
      {chips.length > 1 && <Button type="button" variant="ghost" size="sm" onClick={onClearAll}>{tf("clear")}</Button>}
    </div>
  );
}
