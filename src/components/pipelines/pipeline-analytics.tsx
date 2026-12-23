"use client";

import { useMemo } from "react";
import type { PipelineStage } from "@/types";
import type { BoardView, CurrencyTotal, OverviewRow } from "@/lib/pipelines/board";
import { analyzeOverview, summarizeOverview } from "@/lib/pipelines/board-summary";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/hooks/use-auth";
import { formatMajor } from "@/lib/format/money";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";

/** Amounts per currency side by side ("₹12,000 · $300"); zero in the workspace currency when empty. */
export function formatTotals(totals: CurrencyTotal[], fallbackCurrency: string): string {
  if (totals.length === 0) return formatMajor(0, fallbackCurrency);
  return totals.map((t) => formatMajor(Math.round(t.total), t.currency)).join(" · ");
}

/** Open, won and lost leads as one switch that carries its own numbers: picking a part shows those leads on the board. */
export function LeadsViewSwitch({ overview, view, onView }: {
  /** Null while the board loads. */
  overview: OverviewRow[] | null;
  view: BoardView;
  onView: (view: BoardView) => void;
}) {
  const t = useTranslations("Sales.pipeline");
  const { defaultCurrency } = useAuth();
  const s = useMemo(() => (overview ? summarizeOverview(overview) : null), [overview]);
  const parts = [
    { view: "open" as const, label: t("viewOpen"), count: s?.openCount, total: s?.open },
    { view: "won" as const, label: t("viewWon"), count: s?.wonCount, total: s?.won },
    { view: "lost" as const, label: t("viewLost"), count: s?.lostCount, total: s?.lost },
  ];
  const cell = "flex min-w-0 flex-col rounded-[13px] px-3 py-2 text-start sm:px-4 sm:py-2.5";
  return (
    <div role="group" aria-label={t("viewLabel")} data-support-area="sales.pipelines.summary" className="grid grid-cols-3 gap-1 rounded-2xl bg-muted p-1 sm:grid-cols-4">
      {parts.map((part) => (
        <button key={part.view} type="button" aria-pressed={view === part.view} onClick={() => onView(part.view)}
          className={cn(cell, "cursor-pointer outline-none transition-[background-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring",
            view === part.view ? "bg-card shadow-[0_1px_3px_rgb(0_0_0/0.12)]" : "hover:bg-foreground/[0.04]")}>
          <span className="text-[13px] font-medium text-muted-foreground">
            {part.label}<span className="max-sm:hidden">{part.count === undefined ? "" : ` (${part.count})`}</span>
          </span>
          <span className="text-[17px] font-bold tracking-tight text-foreground tabular-nums sm:hidden">{part.count ?? "–"}</span>
          <span className="text-[20px] leading-7 font-bold tracking-tight wrap-break-word text-foreground tabular-nums max-sm:hidden">
            {part.total ? formatTotals(part.total, defaultCurrency) : "–"}
          </span>
        </button>
      ))}
      <div className={cn(cell, "max-sm:hidden")}>
        <span className="text-[13px] font-medium text-muted-foreground">{t("winRate")}</span>
        <span className="text-[20px] leading-7 font-bold tracking-tight text-foreground tabular-nums">{s?.winRate == null ? "–" : `${s.winRate}%`}</span>
      </div>
    </div>
  );
}

/** Every number of the pipeline in one small window: what it is, how it is worked out, and its value. */
export function PipelineStats({ open, onOpenChange, stages, overview }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stages: PipelineStage[];
  /** The board's SQL aggregate (status x stage x currency) under the current filters. */
  overview: OverviewRow[];
}) {
  const t = useTranslations("Pipelines.analytics");
  const { defaultCurrency } = useAuth();
  const stats = useMemo(() => analyzeOverview(overview, stages), [overview, stages]);
  const rows = [
    { key: "totalDeals", value: String(stats.totalCount) },
    { key: "pipelineValue", value: formatTotals(stats.value, defaultCurrency) },
    { key: "avgDealSize", value: formatTotals(stats.average, defaultCurrency) },
    { key: "weightedValue", value: formatTotals(stats.weighted, defaultCurrency) },
    { key: "wonThisMonth", value: String(stats.wonThisMonth) },
    { key: "lostThisMonth", value: String(stats.lostThisMonth) },
  ] as const;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-support-area="sales.pipelines.analytics">
        <DialogHeader><DialogTitle>{t("title")}</DialogTitle></DialogHeader>
        <dl className="divide-y divide-separator rounded-2xl bg-muted/60 px-4">
          {rows.map((row) => (
            <div key={row.key} className="flex items-start justify-between gap-4 py-3">
              <div className="min-w-0">
                <dt className="text-sm font-medium text-foreground">{t(row.key)}</dt>
                <dd className="mt-0.5 text-xs text-muted-foreground">{t(`${row.key}Tooltip`)}</dd>
              </div>
              <dd className="max-w-[45%] shrink-0 text-end text-[17px] font-semibold wrap-break-word text-foreground tabular-nums">{row.value}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
