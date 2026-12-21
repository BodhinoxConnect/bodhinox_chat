"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/data/client";
import { useAuth } from "@/hooks/use-auth";
import type { Notification } from "@/types";
import { Bell, CheckCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import { cn } from "@/lib/utils";
import { stripBidi } from "@/lib/ui/bidi";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { TYPE_ICON, TYPE_TONE, dayOf, matchesFilter, notificationHref, type Filter } from "@/components/notifications/notification-meta";
import { NotificationFilters } from "@/components/notifications/notifications-panel";

export default function NotificationsPage() {
  const t = useTranslations("Notifications");
  const format = useFormatter();
  const router = useRouter();
  const { accountId } = useAuth();
  const [notifications, setNotifications] = useState<Notification[] | null>(
    null,
  );
  // The list failed to load: what happened, then Retry (never the raw server error).
  const [error, setError] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");

  const load = useCallback(async () => {
    if (!accountId) return;
    const db = createClient();
    const { data, error: fetchErr } = await db
      .from("notifications")
      .select("*")
      .eq("account_id", accountId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (fetchErr) {
      setError(true);
      return;
    }
    setError(false);
    setNotifications((data ?? []) as Notification[]);
  }, [accountId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  // Realtime — new assignments appear without a refresh, and a
  // "mark all read" fired from another tab/device stays in sync here.
  useEffect(() => {
    const db = createClient();
    const channel = db
      .channel("notifications-page")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications" },
        (payload) => {
          if (payload.eventType === "INSERT") {
            const row = payload.new as unknown as Notification;
            setNotifications((prev) => {
              if (!prev) return [row];
              if (prev.some((n) => n.id === row.id)) return prev;
              return [row, ...prev];
            });
          } else if (payload.eventType === "UPDATE") {
            const row = payload.new as unknown as Notification;
            setNotifications((prev) =>
              prev?.map((n) => (n.id === row.id ? { ...n, ...row } : n)) ??
              prev,
            );
          } else if (payload.eventType === "DELETE") {
            const oldRow = payload.old as Partial<Notification>;
            setNotifications(
              (prev) => prev?.filter((n) => n.id !== oldRow.id) ?? prev,
            );
          }
        },
      )
      .subscribe();

    return () => {
      db.removeChannel(channel);
    };
  }, []);

  const markRead = useCallback(
    async (id: string) => {
      // Optimistic — the row is already visually "read" by the time the
      // request lands, so the UI doesn't wait on the round-trip.
      setNotifications(
        (prev) =>
          prev?.map((n) =>
            n.id === id && !n.read_at
              ? { ...n, read_at: new Date().toISOString() }
              : n,
          ) ?? prev,
      );
      const db = createClient();
      const { error: updateErr } = await db
        .from("notifications")
        .update({ read_at: new Date().toISOString() })
        .eq("id", id)
        .is("read_at", null);
      if (updateErr) {
        toast.error(t("markReadFailed"));
        load();
      }
    },
    [load, t],
  );

  const handleClick = useCallback(
    (n: Notification) => {
      if (!n.read_at) markRead(n.id);
      const href = notificationHref(n);
      if (href) router.push(href);
    },
    [markRead, router],
  );

  const unreadIds = notifications?.filter((n) => !n.read_at).map((n) => n.id) ?? [];

  const markAllRead = useCallback(async () => {
    if (unreadIds.length === 0) return;
    setMarkingAll(true);
    const now = new Date().toISOString();
    setNotifications(
      (prev) => prev?.map((n) => (n.read_at ? n : { ...n, read_at: now })) ?? prev,
    );
    const db = createClient();
    const { error: updateErr } = await db
      .from("notifications")
      .update({ read_at: now })
      .is("read_at", null);
    setMarkingAll(false);
    if (updateErr) {
      toast.error(t("markAllFailed"));
      load();
    }
  }, [unreadIds.length, load, t]);

  if (error && notifications === null) {
    return (
      <InlineError
        message={t("loadFailed")}
        onRetry={() => {
          setError(false);
          void load();
        }}
      />
    );
  }

  if (notifications === null) {
    return (
      <div className="mx-auto w-full max-w-3xl">
        <PageLoading rows={8} />
      </div>
    );
  }

  // All or only unread, grouped under Today, Yesterday and Earlier.
  const shown = notifications.filter((n) => matchesFilter(n, filter));
  const groups = (["today", "yesterday", "earlier"] as const)
    .map((day) => ({ day, items: shown.filter((n) => dayOf(n.created_at) === day) }))
    .filter((group) => group.items.length > 0);

  return (
    <div className="mx-auto w-full max-w-3xl" data-support-area="notifications.page">
      <PageHeader
        title={t("title")}
        subtitle={t("descriptionAll")}
        primaryAction={
          <Button
            variant="outline"
            aria-label={t("markAllRead")}
            className="min-h-11 rounded-full max-sm:w-11 max-sm:px-0 sm:min-h-8"
            disabled={unreadIds.length === 0 || markingAll}
            onClick={markAllRead}
          >
            {markingAll ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <CheckCheck className="h-4 w-4" />
            )}
            <span className="max-sm:hidden">{t("markAllRead")}</span>
          </Button>
        }
      />

      {/* All, Unread and each kind of notification, as chips. */}
      <NotificationFilters notifications={notifications} value={filter} onChange={setFilter} className="mb-5 max-w-xl" />

      {notifications.length === 0 ? (
        <EmptyState icon={Bell} title={t("emptyTitle")} body={t("emptyDescAll")} />
      ) : groups.length === 0 ? (
        <EmptyState icon={CheckCheck} title={filter === "unread" ? t("caughtUp") : t("nothingHere")} body={filter === "unread" ? t("caughtUpDesc") : undefined} />
      ) : (
        <div className="space-y-6" data-support-area="notifications.list">
          {groups.map((group) => (
            <section key={group.day} aria-label={t(group.day)}>
              <h2 className="text-muted-foreground mb-2 px-1 text-[11px] font-semibold tracking-wide uppercase">{t(group.day)}</h2>
              <ul className="bg-card ring-border/80 divide-border/70 divide-y overflow-hidden rounded-2xl ring-1" data-support-redact="">
                {group.items.map((n) => {
                  const Icon = TYPE_ICON[n.type] ?? Bell;
                  const typeLabel = n.type in TYPE_ICON ? t(`types.${n.type}`) : null;
                  const isUnread = !n.read_at;
                  return (
                    <li key={n.id}>
                      <button
                        type="button"
                        onClick={() => handleClick(n)}
                        data-unread={isUnread ? "true" : undefined}
                        className="hover:bg-muted/50 focus-visible:bg-muted/50 flex w-full items-start gap-3 px-4 py-3.5 text-start transition-colors duration-150 outline-none"
                      >
                        <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-xl", TYPE_TONE[n.type] ?? "bg-muted text-muted-foreground", !isUnread && "opacity-70")}>
                          <Icon className="size-[18px]" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className={cn("customer-text min-w-0 flex-1 truncate text-[14px]", isUnread ? "text-foreground font-semibold" : "text-foreground/80 font-medium")}>
                              {stripBidi(n.title)}
                            </span>
                            <span className="text-muted-foreground shrink-0 text-[12px] tabular-nums">
                              {group.day === "earlier" ? format.dateTime(new Date(n.created_at), { month: "short", day: "numeric" }) : format.dateTime(new Date(n.created_at), { hour: "numeric", minute: "2-digit" })}
                            </span>
                          </span>
                          {n.body && <span className="customer-text text-muted-foreground mt-0.5 block truncate text-[13px]">{stripBidi(n.body)}</span>}
                          {typeLabel && (
                            <span data-notification-type={n.type} className="text-muted-foreground/80 mt-1 block text-[11px] font-medium">
                              {typeLabel}
                            </span>
                          )}
                        </span>
                        {isUnread && <span role="img" aria-label={t("unread")} className="bg-primary mt-1.5 block size-2 shrink-0 rounded-full" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
