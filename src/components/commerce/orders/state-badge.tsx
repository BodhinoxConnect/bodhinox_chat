"use client";

import type { ReactNode } from "react";
import type { Tone } from "@/lib/commerce/order-state";

const TONES: Record<Tone, string> = {
  ok: "bg-emerald-500/12 text-emerald-800 dark:text-emerald-400",
  warn: "bg-amber-500/14 text-amber-800 dark:text-amber-400",
  bad: "bg-destructive/10 text-red-700 dark:text-red-400",
  accent: "bg-primary/10 text-blue-800 dark:text-primary",
  neutral: "bg-muted text-foreground/80",
};

/** A small soft-coloured state label (payment, fulfilment, stock). */
export function StateBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full px-2 text-xs font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}
