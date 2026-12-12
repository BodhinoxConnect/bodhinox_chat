"use client";

// P4 UI preview (System B): small shared pieces for preview-only screens. A "Preview" pill marks
// anything that is not saved or live yet; System A removes the pill when it wires the feature.

import { useTranslations } from "next-intl";
import type { LucideIcon } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export function PreviewPill({ className }: { className?: string }) {
  const t = useTranslations("P4Preview.common");
  return (
    <span className={cn("shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300", className)}>
      {t("preview")}
    </span>
  );
}

/** An inset card with a title, a hint and the Preview pill. */
export function PreviewCard({ title, hint, icon: Icon, action, children, className }: {
  title: string; hint?: string; icon?: LucideIcon; action?: React.ReactNode; children?: React.ReactNode; className?: string;
}) {
  return (
    <section className={cn("space-y-4 rounded-xl border bg-card p-4 sm:p-5", className)}>
      <div className="flex flex-wrap items-start gap-3">
        {Icon && <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon className="size-4" aria-hidden /></span>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
            <PreviewPill />
          </div>
          {hint && <p className="mt-0.5 text-[13px] text-muted-foreground">{hint}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A labelled switch row; the children show under it while it is on. */
export function ToggleRow({ title, hint, checked, onChange, children }: {
  title: string; hint?: string; checked: boolean; onChange: (on: boolean) => void; children?: React.ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
        <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
      </div>
      {checked && children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** Pill choices in a muted track, like the payment link expiry picker. */
export function PillChoice<T extends string>({ value, onChange, options, label }: {
  value: T; onChange: (v: T) => void; options: { value: T; label: string }[]; label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-0.5 rounded-xl bg-muted p-1">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={cn("h-8 rounded-lg px-3 text-[12px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
            value === o.value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
