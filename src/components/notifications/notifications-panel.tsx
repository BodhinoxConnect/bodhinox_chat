"use client";

// The header bell opens this floating panel (like Notification Centre on a Mac):
// the latest notifications with filter chips, opening one marks it read and goes
// to it, and the expand button opens the full Notifications page.
//
// It opens no live-update stream of its own (one per tab is the budget): it loads
// when it opens and again whenever the shared unread count changes while open.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bell, CheckCheck, Loader2, Maximize2 } from "lucide-react";
import { useNow, useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { toast } from "sonner";
import { createClient } from "@/lib/data/client";
import { useAuth } from "@/hooks/use-auth";
import { useUnreadNotifications } from "@/hooks/use-unread-notifications";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { Notification } from "@/types";
import { cn } from "@/lib/utils";
import { stripBidi } from "@/lib/ui/bidi";
import { FILTERS, TYPE_ICON, TYPE_TONE, dayOf, matchesFilter, notificationHref, type Filter } from "./notification-meta";

/**
 * All, Unread and each kind that has notifications, as one Apple segmented
 * control: segments sized to their labels in a rounded track, so every option fits in the
 * panel without scrolling. Unread shows a dot while anything is unread.
 */
export function NotificationFilters({ notifications, value, onChange, className }: {
  notifications: Notification[];
  value: Filter;
  onChange: (filter: Filter) => void;
  className?: string;
}) {
  const t = useTranslations("Notifications");
  const unread = notifications.filter((n) => !n.read_at).length;
  const shown = FILTERS.filter((f) => f === "all" || f === "unread" || f === value || notifications.some((n) => matchesFilter(n, f)));
  return (
    <div role="group" aria-label={t("filters")} className={cn("bg-muted flex gap-0.5 rounded-[10px] p-0.5", className)} data-support-area="notifications.filters">
      {shown.map((f) => (
        <button
          key={f}
          type="button"
          aria-pressed={value === f}
          onClick={() => onChange(f)}
          title={t(`filter.${f}`)}
          className={cn(
            "relative inline-flex h-7 min-w-0 flex-auto items-center justify-center rounded-lg px-1.5 text-[12px] font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-9",
            value === f ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <span className="truncate">{t(`filter.${f}`)}</span>
          {f === "unread" && unread > 0 && (
            <span role="img" aria-label={t("unreadCount", { count: unread })} className="bg-primary ms-1 size-1.5 shrink-0 rounded-full" />
          )}
        </button>
      ))}
    </div>
  );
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

  const load = useCallback(async () => {
    if (!accountId) return;
    const { data, error } = await createClient()
      .from("notifications")
      .select("*")
      .eq("account_id", accountId)
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) { setFailed(true); return; }
    setFailed(false);
    setItems((data ?? []) as Notification[]);
  }, [accountId]);

  // Load on open, and again when a notification arrives or is read elsewhere.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (open) void load();
  }, [open, load, unreadCount]);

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
          <span className="bg-primary text-primary-foreground ring-card absolute top-1 end-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums ring-2">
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
          <Link
            href="/notifications"
            onClick={() => setOpen(false)}
            aria-label={t("expand")}
            title={t("expand")}
            className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-8 place-items-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <Maximize2 className="size-4" />
          </Link>
        </div>

        {items && items.length > 0 && <NotificationFilters notifications={items} value={filter} onChange={setFilter} className="mx-3 mb-2.5" />}

        <div className="max-h-[min(460px,calc(100dvh-140px))] overflow-y-auto px-2 pb-2 slim-scroll" data-support-redact="">
          {items === null ? (
            failed ? (
              <p className="text-muted-foreground px-2 py-10 text-center text-[13px]">{t("loadFailed")}</p>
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
                <h3 className="text-muted-foreground px-2 pt-1 pb-1 text-[11px] font-semibold tracking-wide uppercase">{t(group.day)}</h3>
                <ul className="space-y-1">
                  {group.items.map((n) => {
                    const Icon = TYPE_ICON[n.type] ?? Bell;
                    const unread = !n.read_at;
                    return (
                      <li key={n.id}>
                        <button
                          type="button"
                          onClick={() => void openOne(n)}
                          data-unread={unread ? "true" : undefined}
                          className={cn(
                            "flex w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-start transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                            unread ? "bg-muted/70 hover:bg-muted" : "hover:bg-muted/60"
                          )}
                        >
                          <span aria-hidden className={cn("grid size-8 shrink-0 place-items-center rounded-[10px]", TYPE_TONE[n.type] ?? "bg-muted text-muted-foreground", !unread && "opacity-70")}>
                            <Icon className="size-4" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-2">
                              <span className={cn("customer-text line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug", unread ? "font-semibold" : "text-foreground/80 font-medium")}>{stripBidi(n.title)}</span>
                              <span className="text-muted-foreground shrink-0 text-[11px] tabular-nums">
                                {group.day === "earlier"
                                  ? format.dateTime(new Date(n.created_at), { month: "short", day: "numeric" })
                                  : format.relativeTime(new Date(n.created_at), { now, style: "narrow" })}
                              </span>
                            </span>
                            {n.body && <span data-store-hide={n.link?.startsWith("/settings?tab=plan") ? "" : undefined} className="customer-text text-muted-foreground mt-0.5 line-clamp-2 block text-[12px] leading-snug">{stripBidi(n.body)}</span>}
                          </span>
                          {unread && <span role="img" aria-label={t("unread")} className="bg-primary mt-1.5 block size-2 shrink-0 rounded-full" />}
                        </button>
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
