"use client";

// The header bell opens this floating panel (like Notification Centre on a Mac):
// the latest notifications with filter chips, opening one marks it read and goes
// to it, and the expand button opens the full Notifications page.
//
// It opens no live-update stream of its own (one per tab is the budget): it loads
// when it opens and again whenever the shared unread count changes while open.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Archive, Bell, CheckCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { useNow, useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { toast } from "sonner";
import { createClient } from "@/lib/data/client";
import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { useUnreadNotifications } from "@/hooks/use-unread-notifications";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { Notification } from "@/types";
import { cn } from "@/lib/utils";
import { stripBidi } from "@/lib/ui/bidi";
import { ANY_TIME, mergeAlerts } from "./alert-pages";
import { FILTERS, TYPE_ICON, TYPE_TONE, dayOf, matchesFilter, notificationHref, type Filter } from "./notification-meta";

/**
 * All, Unread and each kind that has notifications, as one Apple segmented
 * control: segments sized to their labels in a rounded track, so every option fits in the
 * panel without scrolling. Unread shows a dot while anything is unread.
 */
export function NotificationFilters({ notifications, value, onChange, archived = false, className }: {
  notifications: Notification[];
  value: Filter;
  onChange: (filter: Filter) => void;
  /** With "Archived" at the end (A03). */
  archived?: boolean;
  className?: string;
}) {
  const t = useTranslations("Notifications");
  const unread = notifications.filter((n) => !n.read_at).length;
  const shown: Filter[] = FILTERS.filter((f) => f === "all" || f === "unread" || f === value || notifications.some((n) => matchesFilter(n, f)));
  if (archived) shown.push("archived");
  const label = (f: Filter) => (f === "archived" ? t("archive.filter") : t(`filter.${f}`));
  return (
    <div role="group" aria-label={t("filters")} className={cn("bg-muted flex gap-0.5 overflow-x-auto rounded-full p-0.5 [scrollbar-width:none]", className)} data-support-area="notifications.filters">
      {shown.map((f) => (
        <button
          key={f}
          type="button"
          aria-pressed={value === f}
          onClick={() => onChange(f)}
          title={label(f)}
          className={cn(
            "relative inline-flex h-7 min-w-fit flex-auto items-center justify-center rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-9",
            value === f ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <span className="truncate">{label(f)}</span>
          {f === "unread" && unread > 0 && (
            <span role="img" aria-label={t("unreadCount", { count: unread })} className="bg-primary ms-1 size-1.5 shrink-0 rounded-full" />
          )}
        </button>
      ))}
    </div>
  );
}

/** "Archive" on one alert (A03). Its name for a screen reader also says which alert: the element with `titleId`. */
export function ArchiveButton({ alertId, titleId, onClick, className }: { alertId: string; titleId: string; onClick: () => void; className?: string }) {
  const t = useTranslations("Notifications.archive");
  return (
    <Button variant="ghost" size="icon" id={`${titleId}-archive`} aria-label={t("action")} aria-labelledby={`${titleId}-archive ${titleId}`} title={t("action")}
      data-archive={alertId} onClick={onClick} className={cn("text-muted-foreground", className)}>
      <Archive aria-hidden />
    </Button>
  );
}

/** Keeps the keyboard in the list once an archived alert is gone: the next one's button, else the one before, else the list. */
export function focusAfterArchive(list: HTMLElement | null, shown: Notification[], id: string) {
  const i = shown.findIndex((n) => n.id === id);
  const near = shown[i + 1] ?? shown[i - 1];
  requestAnimationFrame(() => ((near && list?.querySelector<HTMLElement>(`[data-archive="${near.id}"]`)) || list)?.focus());
}

export function NotificationsBell({ ariaLabel, title }: { ariaLabel: string; title: string }) {
  const t = useTranslations("Notifications");
  const format = useFormatter();
  // Ticks each minute so "5 min ago" stays true while the panel is open.
  const now = useNow({ updateInterval: 60_000 });
  const router = useRouter();
  const { accountId } = useAuth();
  const unreadCount = useUnreadNotifications();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Notification[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [markingAll, setMarkingAll] = useState(false);
  // A03: archived alerts stay out of the panel, and members who may mark as read may archive.
  const channels = useWorkspaceChannels();
  const findTools = channels.data?.findTools === true;
  const ready = !!channels.data || !channels.loading;
  const canArchive = useCan("send-messages", "own") && findTools;
  const [archivingAll, setArchivingAll] = useState(false);
  const gone = useRef(new Set<string>());
  const list = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);

  const load = useCallback(async () => {
    if (!accountId || !ready) return;
    const query = createClient()
      .from("notifications")
      .select("*")
      .eq("account_id", accountId);
    const { data, error } = await (findTools ? query.is("archived_at", null) : query)
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) { setFailed(true); return; }
    setFailed(false);
    setItems(((data ?? []) as Notification[]).filter((n) => !gone.current.has(n.id)));
  }, [accountId, ready, findTools]);

  // Load on open, and again when a notification arrives or is read elsewhere. With A03 many changes in a row make one load.
  useEffect(() => {
    const again = open && wasOpen.current;
    wasOpen.current = open;
    if (again && findTools) {
      const timer = setTimeout(() => void load(), 400);
      return () => clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (open) void load();
  }, [open, load, unreadCount, findTools]);

  const openOne = async (n: Notification) => {
    const href = notificationHref(n);
    setOpen(false);
    if (href) router.push(href);
    if (n.read_at) return;
    const now = new Date().toISOString();
    setItems((prev) => prev?.map((x) => (x.id === n.id ? { ...x, read_at: now } : x)) ?? prev);
    const { error } = await createClient().from("notifications").update({ read_at: now }).eq("id", n.id).is("read_at", null);
    if (error) toast.error(t("markReadFailed"));
  };

  const markAllRead = async () => {
    setMarkingAll(true);
    const now = new Date().toISOString();
    setItems((prev) => prev?.map((x) => (x.read_at ? x : { ...x, read_at: now })) ?? prev);
    const { error } = await createClient().from("notifications").update({ read_at: now }).is("read_at", null);
    setMarkingAll(false);
    if (error) { toast.error(t("markAllFailed")); void load(); }
  };

  // Off the screen at once, back in their place when the server refuses.
  const archive = async (rows: Notification[], one: boolean) => {
    for (const n of rows) gone.current.add(n.id);
    setItems((prev) => prev?.filter((n) => !gone.current.has(n.id)) ?? prev);
    const now = new Date().toISOString();
    const table = createClient().from("notifications");
    const { error } = await (one ? table.update({ archived_at: now, read_at: now }).eq("id", rows[0].id)
      : table.update({ archived_at: now }).gt("read_at", ANY_TIME).is("archived_at", null));
    if (error) {
      for (const n of rows) gone.current.delete(n.id);
      setItems((prev) => mergeAlerts(prev ?? [], rows));
      toast.error(t(one ? "archive.failed" : "archive.allFailed"));
    } else if (!one || items?.length === 1) {
      // After "all" the load alone says which are archived: one just marked as read may not be.
      if (!one) for (const n of rows) gone.current.delete(n.id);
      void load(); // the next alerts take their place
    }
  };
  const archiveAllRead = async () => {
    setArchivingAll(true);
    await archive((items ?? []).filter((n) => n.read_at), false);
    setArchivingAll(false);
  };

  const shown = (items ?? []).filter((n) => matchesFilter(n, filter));
  const groups = (["today", "yesterday", "earlier"] as const)
    .map((day) => ({ day, items: shown.filter((n) => dayOf(n.created_at) === day) }))
    .filter((g) => g.items.length > 0);
  const anyUnread = (items ?? []).some((n) => !n.read_at);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={ariaLabel}
        title={title}
        className={cn(
          "text-muted-foreground hover:bg-muted hover:text-foreground relative flex h-9 w-9 pointer-coarse:size-11 items-center justify-center rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          open && "bg-muted text-foreground"
        )}
      >
        <Bell className="h-[18px] w-[18px]" />
        {unreadCount > 0 && (
          <span className="bg-primary text-primary-foreground ring-card absolute -top-0.5 -end-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums ring-2">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        data-notifications-panel=""
        data-support-area="notifications.bell-panel"
        className="w-[min(380px,calc(100vw-16px))] gap-0 overflow-hidden rounded-2xl p-0 shadow-[0_18px_50px_-12px_rgb(0_0_0/0.28),0_4px_12px_-4px_rgb(0_0_0/0.12)] ring-black/[0.06] dark:ring-white/10"
      >
        <div className="flex items-center gap-1 px-4 pt-3.5 pb-2">
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{t("title")}</h2>
          <button
            type="button"
            onClick={markAllRead}
            disabled={!anyUnread || markingAll}
            aria-label={t("markAllRead")}
            title={t("markAllRead")}
            className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-8 place-items-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
          >
            {markingAll ? <Loader2 className="size-4 animate-spin" /> : <CheckCheck className="size-4" />}
          </button>
          {canArchive && (
            <Button variant="ghost" size="icon" onClick={archiveAllRead} disabled={archivingAll || !(items ?? []).some((n) => n.read_at)}
              aria-label={t("archive.allRead")} title={t("archive.allRead")} data-archive-all="" className="text-muted-foreground">
              {archivingAll ? <Loader2 className="animate-spin" /> : <Archive aria-hidden />}
            </Button>
          )}
        </div>

        {items && items.length > 0 && <NotificationFilters notifications={items} value={filter} onChange={setFilter} className="mx-3 mb-2.5" />}

        <div ref={list} tabIndex={canArchive ? -1 : undefined} className="max-h-[min(460px,calc(100dvh-140px))] overflow-y-auto px-2 pb-2 outline-none slim-scroll" data-support-redact="">
          {items === null ? (
            failed ? (
              <InlineError message={t("loadFailed")} onRetry={() => { setFailed(false); void load(); }} />
            ) : (
              <div className="grid place-items-center py-10"><Loader2 className="text-muted-foreground size-5 animate-spin" /></div>
            )
          ) : groups.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
              <span className="bg-muted text-muted-foreground grid size-10 place-items-center rounded-full">
                {items.length === 0 ? <Bell className="size-5" /> : <CheckCheck className="size-5" />}
              </span>
              <p className="text-[13px] font-semibold">{items.length === 0 ? t("emptyTitle") : filter === "unread" ? t("caughtUp") : t("nothingHere")}</p>
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.day} aria-label={t(group.day)} className="pt-1">
                <h3 className="text-muted-foreground px-2 pt-1 pb-1 text-xs font-semibold">{t(group.day)}</h3>
                <ul className="space-y-1">
                  {group.items.map((n) => {
                    const Icon = TYPE_ICON[n.type] ?? Bell;
                    const unread = !n.read_at;
                    return (
                      <li key={n.id} className={canArchive ? "flex items-start gap-0.5" : undefined}>
                        <button
                          type="button"
                          onClick={() => void openOne(n)}
                          data-unread={unread ? "true" : undefined}
                          className={cn(
                            "flex w-full min-w-0 items-start gap-3 rounded-xl px-2.5 py-2.5 text-start transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                            unread ? "bg-muted/70 hover:bg-muted" : "hover:bg-muted/60"
                          )}
                        >
                          <span aria-hidden className={cn("grid size-8 shrink-0 place-items-center rounded-[10px]", TYPE_TONE[n.type] ?? "bg-muted text-muted-foreground", !unread && "opacity-70")}>
                            <Icon className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-2">
                              <span id={canArchive ? `panel-alert-${n.id}` : undefined} className={cn("customer-text line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug", unread ? "font-semibold" : "text-foreground/80 font-medium")}>{stripBidi(n.title)}</span>
                              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                                {group.day === "earlier"
                                  ? format.dateTime(new Date(n.created_at), { month: "short", day: "numeric" })
                                  : format.relativeTime(new Date(n.created_at), { now, style: "narrow" })}
                              </span>
                            </span>
                            {n.body && <span className="customer-text text-muted-foreground mt-0.5 line-clamp-2 block text-[12px] leading-snug">{stripBidi(n.body)}</span>}
                          </span>
                          {unread && <span role="img" aria-label={t("unread")} className="bg-primary mt-1.5 block size-2 shrink-0 rounded-full" />}
                        </button>
                        {canArchive && (
                          <ArchiveButton alertId={n.id} titleId={`panel-alert-${n.id}`} className="mt-1.5"
                            onClick={() => { focusAfterArchive(list.current, shown, n.id); void archive([n], true); }} />
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
        </div>

        <Link
          href="/notifications"
          onClick={() => setOpen(false)}
          className="border-border/70 text-primary hover:bg-muted/60 block border-t px-4 py-2.5 text-center text-[13px] font-medium transition-colors outline-none focus-visible:bg-muted/60"
        >
          {t("seeAll")}
        </Link>
      </PopoverContent>
    </Popover>
  );
}
