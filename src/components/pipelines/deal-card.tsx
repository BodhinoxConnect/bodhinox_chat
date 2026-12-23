"use client";

import type { Deal, PipelineStage } from "@/types";
import { useAuth } from "@/hooks/use-auth";
import { ArrowRight, Calendar, Check, Eye, ListChecks, MoreHorizontal, Trash2, X } from "lucide-react";
import { formatMajor } from "@/lib/format/money";
import { cn } from "@/lib/utils";
import { useFormatter, useTranslations } from "next-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface DealCardProps {
  deal: Deal;
  onEdit: (deal: Deal) => void;
  isOverlay?: boolean;
  /** The pipeline's stages, for the card menu's "Move to" (touch screens cannot drag). */
  stages?: PipelineStage[];
  onMove?: (deal: Deal, stageId: string) => void;
  onDelete?: (deal: Deal) => void;
}

/** Keeps a press on the card menu from starting a drag (pointer or keyboard sensor) or opening the deal. */
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** Today as YYYY-MM-DD on this computer, to compare with a close date. */
const today = () => new Date().toLocaleDateString("en-CA");

function initials(name?: string, fallback?: string) {
  const source = (name || fallback || "?").trim();
  if (!source) return "?";
  return source.charAt(0).toUpperCase();
}

export function DealCard({ deal, onEdit, isOverlay, stages, onMove, onDelete }: DealCardProps) {
  const t = useTranslations("Pipelines.card");
  const ts = useTranslations("Sales.pipeline");
  const format = useFormatter();
  const closes = deal.expected_close_date?.slice(0, 10);
  const late = Boolean(closes) && (deal.status ?? "open") === "open" && closes! < today();
  const { defaultCurrency } = useAuth();
  const contactLabel = deal.contact?.name || deal.contact?.phone || t("noContact");
  const assigneeLabel = deal.assignee?.full_name || null;
  const openTasks = deal.open_tasks ?? 0;
  const showMenu = !isOverlay && Boolean(onMove || onDelete);
  const otherStages = (stages ?? []).filter((s) => s.id !== deal.stage_id);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={(e) => {
          // `onClick` still fires after a non-drag tap: a mouse drag needs 5px of
          // movement and a touch drag a 250ms long-press.
          if (isOverlay) return;
          e.stopPropagation();
          onEdit(deal);
        }}
        className={`group relative flex w-full ${isOverlay || onMove ? "cursor-grab" : "cursor-pointer"} flex-col gap-2 rounded-xl border border-border bg-card py-2.5 pl-3 ${showMenu ? "pr-9" : "pr-2.5"} text-left transition-[box-shadow,opacity] duration-150 focus-visible:outline-2 focus-visible:outline-primary ${
          isOverlay
            ? "shadow-[0_12px_32px_rgb(0_0_0/0.16)]"
            : "hover:shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_14px_rgb(0_0_0/0.06)]"
        }`}
      >
        <div className="flex items-start justify-between gap-1.5">
          <h3 className="min-w-0 flex-1 text-sm font-semibold leading-snug text-foreground break-words">
            {deal.title}
          </h3>
          {deal.status === "won" && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:text-emerald-400">
              <Check className="h-3 w-3" />
              {t("won")}
            </span>
          )}
          {deal.status === "lost" && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
              <X className="h-3 w-3" />
              {t("lost")}
            </span>
          )}
        </div>

        {deal.status === "lost" && deal.lost_reason && (
          <p className="truncate text-xs text-muted-foreground" title={deal.lost_reason}>
            {deal.lost_reason}
          </p>
        )}

        <p className="-mt-1 truncate text-[13px] text-muted-foreground">{contactLabel}</p>

        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span className="text-sm font-semibold tabular-nums text-foreground">
            {formatMajor(Number(deal.value) || 0, deal.currency ?? defaultCurrency)}
          </span>
          <span className="flex items-center gap-2">
            {openTasks > 0 && (
              <span title={t("openTasks", { count: openTasks })} className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground" data-testid="deal-open-tasks">
                <ListChecks className="h-3 w-3" aria-hidden />
                <span aria-hidden>{openTasks}</span>
                <span className="sr-only">{t("openTasks", { count: openTasks })}</span>
              </span>
            )}
            {deal.expected_close_date && (
              <span className={cn("flex items-center gap-1 whitespace-nowrap text-xs", late ? "font-medium text-destructive" : "text-muted-foreground")}>
                <Calendar className="h-3 w-3" aria-hidden />
                {/* A calendar day, not an instant: shown as that day in any zone. */}
                {format.dateTime(new Date(`${closes}T12:00:00Z`), { day: "numeric", month: "short", year: closes!.startsWith(today().slice(0, 4)) ? undefined : "numeric", timeZone: "UTC" })}
                {late && <span className="sr-only">{ts("closeDatePassed")}</span>}
              </span>
            )}
            {assigneeLabel && (
              <span
                title={assigneeLabel}
                className="flex size-5 items-center justify-center rounded-full bg-muted text-xs font-semibold text-foreground"
              >
                {initials(assigneeLabel)}
              </span>
            )}
          </span>
        </div>
      </button>
      {showMenu && (
        <div className="absolute top-1.5 right-1.5" onPointerDown={stop} onKeyDown={stop} onClick={stop}>
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={ts("dealActions", { title: deal.title })}
              className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
            >
              <MoreHorizontal className="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onClick={() => onEdit(deal)}>
                <Eye className="h-4 w-4" /> {ts("openDeal")}
              </DropdownMenuItem>
              {onMove && otherStages.length > 0 && <DropdownMenuSeparator />}
              {onMove && otherStages.map((s) => (
                <DropdownMenuItem key={s.id} onClick={() => onMove(deal, s.id)}>
                  <ArrowRight className="h-4 w-4" /> {ts("moveTo", { stage: s.name })}
                </DropdownMenuItem>
              ))}
              {onDelete && <DropdownMenuSeparator />}
              {onDelete && (
                <DropdownMenuItem variant="destructive" onClick={() => onDelete(deal)}>
                  <Trash2 className="h-4 w-4" /> {ts("deleteDeal")}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}
