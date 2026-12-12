"use client";

// P4 UI preview (System B): support tickets on a chat (number, priority, type, status). Sample data
// and local state; System A adds a tickets table (account_id, conversation, contact, number per
// workspace) and routes. Not Khaga Support (that is Bodhinox's own help desk for workspaces).

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Ticket } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PillChoice, PreviewPill } from "@/components/preview/preview-kit";
import { PanelIcon } from "../panel-icon";
import { cn } from "@/lib/utils";

const PRIORITY_TONE = {
  low: "bg-muted text-muted-foreground",
  normal: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
  high: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  urgent: "bg-red-500/10 text-red-700 dark:text-red-300",
} as const;
type Priority = keyof typeof PRIORITY_TONE;
type Kind = "question" | "complaint" | "return" | "delivery";

export function TicketSection({ summaryClass }: { summaryClass: string }) {
  const t = useTranslations("P4Preview.inbox.ticket");
  // P4 UI preview: a chat starts without a ticket; "Open ticket" makes a sample one.
  const [ticket, setTicket] = useState<null | { number: number; priority: Priority; kind: Kind; status: "open" | "solved" }>(null);
  const [open, setOpen] = useState(false);
  return (
    <details data-panel-section="ticket" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className={summaryClass}>
        <PanelIcon icon={Ticket} tone="violet" />
        <h3>{t("title")}</h3>
        <PreviewPill />
        <span className="flex-1" />
        {ticket && <span className="text-xs font-medium text-muted-foreground">#{ticket.number}</span>}
      </summary>
      <div className="space-y-2.5 pt-1 pb-2">
        {!ticket ? (
          <Button size="sm" variant="outline" className="rounded-full" onClick={() => setTicket({ number: 1043, priority: "normal", kind: "question", status: "open" })}>
            {t("open")}
          </Button>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium", PRIORITY_TONE[ticket.priority])}>{t(`priority.${ticket.priority}`)}</span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium">{t(`kind.${ticket.kind}`)}</span>
              <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-medium", ticket.status === "open" ? "bg-green-500/10 text-green-700 dark:text-green-300" : "bg-muted text-muted-foreground")}>
                {t(`status.${ticket.status}`)}
              </span>
            </div>
            <PillChoice label={t("priorityLabel")} value={ticket.priority} onChange={(priority) => setTicket({ ...ticket, priority })}
              options={(Object.keys(PRIORITY_TONE) as Priority[]).map((p) => ({ value: p, label: t(`priority.${p}`) }))} />
            <PillChoice label={t("kindLabel")} value={ticket.kind} onChange={(kind) => setTicket({ ...ticket, kind })}
              options={(["question", "complaint", "return", "delivery"] as Kind[]).map((k) => ({ value: k, label: t(`kind.${k}`) }))} />
            <Button size="sm" variant="outline" className="rounded-full"
              onClick={() => setTicket({ ...ticket, status: ticket.status === "open" ? "solved" : "open" })}>
              {ticket.status === "open" ? t("markSolved") : t("reopen")}
            </Button>
          </>
        )}
      </div>
    </details>
  );
}
