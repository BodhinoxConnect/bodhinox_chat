"use client";

import { useTranslations } from "next-intl";
import { useId, type ReactNode } from "react";
import { Check, SlidersHorizontal, X } from "lucide-react";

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
      <PopoverContent align="start" className="slim-scroll max-h-(--available-height) w-[min(20rem,calc(100vw-1.5rem))] gap-4 overflow-y-auto rounded-2xl bg-popover! p-4">
        <div className="flex min-h-7 items-center justify-between gap-2">
          <p className="text-[15px] font-semibold text-foreground">{tf("title")}</p>
          {count > 0 && <Button type="button" variant="ghost" size="sm" className="-me-2 text-primary" onClick={onClear}>{tf("clear")}</Button>}
        </div>
        {children}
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

/** One choice of a Filters panel with every option in sight: rows with a tick on the picked one, as iOS lists. */
export function FilterOptions({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const name = useId();
  return (
    <div className="space-y-1.5">
      <p className="px-1 text-[13px] font-medium text-muted-foreground">{label}</p>
      <div role="radiogroup" aria-label={label}
        className="slim-scroll divide-separator border-separator max-h-60 divide-y overflow-y-auto rounded-xl border bg-foreground/[0.03]">
        {options.map((option) => (
          <label key={option.value}
            className="has-focus-visible:ring-ring flex min-h-10 cursor-pointer items-center gap-3 px-3 text-sm text-foreground transition-colors duration-150 first:rounded-t-xl last:rounded-b-xl hover:bg-foreground/[0.04] has-focus-visible:ring-2 has-focus-visible:ring-inset pointer-coarse:min-h-11">
            <input type="radio" name={name} value={option.value} checked={option.value === value} onChange={() => onChange(option.value)} className="sr-only" />
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            {option.value === value && <Check aria-hidden className="size-4 shrink-0 text-primary" strokeWidth={2.5} />}
          </label>
        ))}
      </div>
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
