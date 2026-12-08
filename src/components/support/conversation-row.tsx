"use client";

// Khaga Support's conversation row and its chips, shared by the panel (khaga-support.tsx): the ticket chip
// (CS-0042 · In queue / Assigned / Waiting on you / Resolved), the status badge, and the relative time.

import { useFormatter, useNow, useTranslations } from "next-intl";
import { UserRound } from "lucide-react";
import { KhagaIcon } from "@/components/agents/khaga-icon";
import { cn } from "@/lib/utils";
import type { SupportConversationView } from "./support-api";
import { ticketChip } from "./support-files";

export const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
export const CARD = "bg-card rounded-2xl shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_16px_-6px_rgb(0_0_0/0.12)] ring-1 ring-black/[0.05] dark:ring-white/10";

export function StatusBadge({ c }: { c: Pick<SupportConversationView, "status" | "handedOff"> }) {
  const t = useTranslations("KhagaSupport");
  const key = c.status === "resolved" ? "resolved" : c.handedOff ? "withTeam" : "withKhaga";
  return (
    <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold",
      key === "resolved" ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
        : key === "withTeam" ? "bg-blue-500/12 text-blue-700 dark:text-blue-300" : "bg-muted text-muted-foreground")}>
      {t(`status.${key}`)}
    </span>
  );
}

export const CHIP_TONE = {
  queue: "bg-muted text-muted-foreground",
  assigned: "bg-blue-500/12 text-blue-700 dark:text-blue-300",
  waiting: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  resolved: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
} as const;

/** CS-0042 · In queue / Assigned / Waiting on you / Resolved. */
export function TicketChip({ c }: { c: Pick<SupportConversationView, "ticketKey" | "ticketStatus" | "assigneeName"> }) {
  const t = useTranslations("KhagaSupport");
  const state = ticketChip(c);
  if (!state || !c.ticketKey) return null;
  return (
    <span data-testid="khaga-ticket-chip" data-state={state}
      className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap", CHIP_TONE[state])}>
      <span className="font-mono">{c.ticketKey}</span>·<span>{t(`ticket.${state}`)}</span>
    </span>
  );
}

export function useWhen() {
  const format = useFormatter();
  // A shared clock, so "2 minutes ago" moves on and next-intl has its reference time.
  const now = useNow({ updateInterval: 60_000 });
  return (iso: string) => {
    const d = new Date(iso);
    return now.getTime() - d.getTime() < 7 * 86_400_000 ? format.relativeTime(d, now) : format.dateTime(d, { dateStyle: "medium" });
  };
}

export function ConversationRow({ c, onOpen }: { c: SupportConversationView; onOpen: () => void }) {
  const t = useTranslations("KhagaSupport");
  const when = useWhen();
  return (
    <button type="button" onClick={onOpen} data-testid="khaga-conversation"
      className={cn("hover:bg-muted/60 flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors", FOCUS)}>
      <span className="bg-muted relative grid size-10 shrink-0 place-items-center rounded-full">
        {c.handedOff ? <UserRound className="text-muted-foreground size-5" /> : <KhagaIcon character="support" className="size-7" />}
        {c.unread && <span aria-label={t("unread")} className="ring-background absolute top-0 right-0 size-2.5 rounded-full bg-red-500 ring-2" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className={cn("min-w-0 flex-1 truncate text-[14px]", c.unread ? "font-semibold" : "font-medium")}>{c.subject}</span>
          <span className="text-muted-foreground shrink-0 text-[11px]">{when(c.lastMessageAt)}</span>
        </span>
        <span className="text-muted-foreground flex items-center gap-2 text-[12px]">
          <span className="min-w-0 flex-1 truncate">
            {c.authorName ? `${c.authorName} · ` : ""}{c.previewNotice ? t(`notice.${c.previewNotice}`) : c.preview ?? ""}
          </span>
          {c.ticketKey ? <TicketChip c={c} /> : <StatusBadge c={c} />}
        </span>
      </span>
    </button>
  );
}
