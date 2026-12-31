"use client";

// The contact sidebar's "Chat history" section: who this conversation was
// assigned to, by whom, who resolved it and when it reopened, newest first
// (GET /api/conversations/{id}/handling). Shown to every member who can see
// the chat; it reloads when the conversation or the sidebar's refresh token
// changes, so an assignment made in the thread appears here.

import { useEffect, useState } from "react";
import { ChevronDown, CheckCircle2, History, RotateCcw, UserMinus, UserPlus } from "lucide-react";
import { Bdi } from '@/components/ui/bdi';
import { PanelIcon } from '@/components/inbox/panel-icon';
import { useTranslations } from "next-intl";

import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { authFetch } from "@/lib/auth/client";
import type { HandlingEvent } from "@/lib/inbox/handling-history";
import { cn } from "@/lib/utils";

const ICON = { assigned: UserPlus, unassigned: UserMinus, resolved: CheckCircle2, reopened: RotateCcw } as const;
/** A colour per kind of event: assigned blue, unassigned grey, resolved green, reopened amber. */
const TONE = {
  assigned: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  unassigned: "bg-muted text-muted-foreground",
  resolved: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  reopened: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
} as const;
/** How many events show before "Show all". */
const COLLAPSED = 5;

/** The sentence for one event, from its kind and who was involved (pure, unit-tested). */
export function handlingSentence(
  event: HandlingEvent,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const name = (p: HandlingEvent["to"]) => (p ? (p.name ?? t("formerMember")) : "");
  const by = event.actor ? name(event.actor) : null;
  switch (event.kind) {
    case "assigned":
      if (event.actor && event.to && event.actor.id === event.to.id) return t("tookIt", { to: name(event.to) });
      return by ? t("assignedBy", { to: name(event.to), by }) : t("assignedAuto", { to: name(event.to) });
    case "unassigned":
      return by ? t("unassignedBy", { from: name(event.from), by }) : t("unassignedAuto", { from: name(event.from) });
    case "resolved":
      return by ? t("resolvedBy", { by }) : t("resolvedAuto");
    case "reopened":
      return by ? t("reopenedBy", { by }) : t("reopenedAuto");
  }
}

export function HandlingHistory({ conversationId, refreshToken, className }: {
  conversationId: string;
  refreshToken?: string | number;
  className?: string;
}) {
  const t = useTranslations("Inbox.history");
  const { formatWith } = useWorkspaceTime();
  // Keyed by the conversation it was read for, so switching chats never shows the previous chat's history.
  const [loaded, setLoaded] = useState<{ conversationId: string; events: HandlingEvent[] | null } | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/handling`, { cache: "no-store" })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as { events?: HandlingEvent[] } | null;
        if (cancelled) return;
        setLoaded({ conversationId, events: res.ok && Array.isArray(json?.events) ? json.events : null });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ conversationId, events: null });
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, refreshToken]);

  const current = loaded?.conversationId === conversationId ? loaded : null;
  const events = current?.events ?? null;
  const failed = current !== null && current.events === null;

  const shown = events ? (showAll ? events : events.slice(0, COLLAPSED)) : [];
  return (
    <details className={className} aria-labelledby={`handling-${conversationId}`} data-support-area="inbox.contact-sidebar.handling-history">
      <summary className="studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold">
        <PanelIcon icon={History} tone="slate" />
        <h3 id={`handling-${conversationId}`}>{t("title")}</h3>
        {events && events.length > 0 && (
          <span className="bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] font-semibold tabular-nums">{events.length}</span>
        )}
      </summary>
      {failed ? (
        <p className="text-muted-foreground mt-2 text-xs">{t("loadFailed")}</p>
      ) : events === null ? (
        <p className="text-muted-foreground mt-2 text-xs" role="status">{t("loading")}</p>
      ) : events.length === 0 ? (
        <p className="text-muted-foreground mt-2 text-xs">{t("empty")}</p>
      ) : (
        // A timeline in an inset card: a coloured tile per event joined by a thin line, the
        // sentence with its time below; "Show all" is the card's last row.
        <div data-panel-card className="bg-card ring-border/80 mt-1.5 overflow-hidden rounded-xl ring-1">
          <ol className="px-3 pt-3 pb-1">
            {shown.map((event, i) => {
              const Icon = ICON[event.kind];
              const at = new Date(event.at);
              const today = at.toDateString() === new Date().toDateString();
              return (
                <li key={event.id} className="relative flex gap-2.5 pb-3" data-handling={event.kind}>
                  {i < shown.length - 1 && <span aria-hidden className="bg-border absolute top-7 bottom-0.5 start-[11.5px] w-px" />}
                  <span aria-hidden className={cn("relative grid size-6 shrink-0 place-items-center rounded-full", TONE[event.kind])}>
                    <Icon className="size-3.5" />
                  </span>
                  <div className="min-w-0 pt-px">
                    <p className="text-foreground text-[12.5px] leading-[18px] font-medium break-words">{handlingSentence(event, t)}</p>
                    {event.close_reason && (
                      <p className="text-muted-foreground text-[12px] leading-[17px] [overflow-wrap:anywhere]" data-close-reason-shown>
                        {t.rich("reason", { name: event.close_reason.name, bdi: () => <Bdi>{event.close_reason!.name}</Bdi> })}
                      </p>
                    )}
                    <time dateTime={event.at} className="text-muted-foreground text-[11px] tabular-nums">
                      {formatWith(event.at, today ? { hour: "numeric", minute: "2-digit" } : { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
                    </time>
                  </div>
                </li>
              );
            })}
          </ol>
          {events.length > COLLAPSED && (
            <button type="button" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}
              className="text-primary hover:bg-muted/50 border-border/70 flex h-9 w-full items-center justify-center gap-1 border-t text-[12.5px] font-medium transition-colors">
              {showAll ? t("showLess") : t("showAll", { count: String(events.length) })}
              <ChevronDown className={cn("size-3.5 transition-transform", showAll && "rotate-180")} aria-hidden />
            </button>
          )}
        </div>
      )}
    </details>
  );
}
