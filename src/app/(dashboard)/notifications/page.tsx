"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/data/client";
import { useAuth } from "@/hooks/use-auth";
import type { Notification } from "@/types";
import {
  AlarmClock,
  AtSign,
  Bell,
  CalendarCheck,
  CalendarClock,
  CalendarX,
  CalendarOff,
  CheckCheck,
  CreditCard,
  FileX,
  Loader2,
  Megaphone,
  MessageSquare,
  Smartphone,
  UserPlus,
  Webhook,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "next-intl";
import { safeNotificationLink } from "@/lib/notifications/link";

// Icon per notification type.
const TYPE_ICON: Record<Notification["type"], typeof Bell> = {
  conversation_assigned: UserPlus,
  whatsapp_number_health: Smartphone,
  instagram_account_health: AtSign,
  payment_received: CreditCard,
  assigned_message: MessageSquare,
  mention: AtSign,
  sla_breach: AlarmClock,
  campaign_finished: Megaphone,
  template_rejected: FileX,
  billing: CreditCard,
  appointment_booked: CalendarCheck,
  appointment_cancelled: CalendarX,
  appointment_rescheduled: CalendarClock,
  appointment_no_show: CalendarOff,
  automation_notice: Zap,
  webhook_disabled: Webhook,
};

// A colour per kind: assignments blue, mentions violet, health amber, money green,
// overdue red, campaigns pink, bookings sky, automations orange.
const TYPE_TONE: Record<Notification["type"], string> = {
  conversation_assigned: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  assigned_message: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  mention: "bg-violet-500/12 text-violet-600 dark:text-violet-400",
  whatsapp_number_health: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  instagram_account_health: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  template_rejected: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  webhook_disabled: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  payment_received: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  billing: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  sla_breach: "bg-red-500/10 text-red-600 dark:text-red-400",
  campaign_finished: "bg-pink-500/12 text-pink-600 dark:text-pink-400",
  appointment_booked: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  appointment_cancelled: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  appointment_rescheduled: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  appointment_no_show: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  automation_notice: "bg-orange-500/12 text-orange-600 dark:text-orange-400",
};

type Day = "today" | "yesterday" | "earlier";
function dayOf(iso: string): Day {
  const at = new Date(iso);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (at >= start) return "today";
  start.setDate(start.getDate() - 1);
  return at >= start ? "yesterday" : "earlier";
}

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
  const [onlyUnread, setOnlyUnread] = useState(false);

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
      // The server-chosen link wins, but only as a same-origin relative path.
      const link = safeNotificationLink(n.link);
      if (link) {
        router.push(link);
      } else if (n.conversation_id) {
        router.push(`/inbox?c=${n.conversation_id}`);
      } else if (n.type === "whatsapp_number_health") {
        // Number health alerts open the WhatsApp numbers settings.
        router.push("/settings?tab=whatsapp");
      } else if (n.type === "instagram_account_health") {
        router.push("/settings?tab=instagram");
      } else if (n.type.startsWith("appointment_")) {
        // Booking alerts carry /appointments?id=<id>; without it, open the schedule.
        router.push("/appointments");
      }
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
  const shown = onlyUnread ? notifications.filter((n) => !n.read_at) : notifications;
  const groups = (["today", "yesterday", "earlier"] as const)
    .map((day) => ({ day, items: shown.filter((n) => dayOf(n.created_at) === day) }))
    .filter((group) => group.items.length > 0);

  return (
    <div className="mx-auto w-full max-w-3xl">
      <PageHeader
        title={t("title")}
        subtitle={t("descriptionAll")}
        primaryAction={
          <Button
            variant="outline"
            className="min-h-11 rounded-full sm:min-h-8"
            disabled={unreadIds.length === 0 || markingAll}
            onClick={markAllRead}
          >
            {markingAll ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <CheckCheck className="h-4 w-4" />
            )}
            {t("markAllRead")}
          </Button>
        }
      />

      {/* All / Unread, as a segmented control. */}
      <div role="group" aria-label={t("title")} className="bg-muted mb-5 inline-flex rounded-full p-1">
        {([false, true] as const).map((unread) => (
          <button
            key={String(unread)}
            type="button"
            aria-pressed={onlyUnread === unread}
            onClick={() => setOnlyUnread(unread)}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:h-11",
              onlyUnread === unread ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
            )}
          >
            {unread ? t("unread") : t("all")}
            {unread && unreadIds.length > 0 && (
              <span className="bg-primary text-primary-foreground rounded-full px-1.5 text-[11px] leading-[18px] font-semibold tabular-nums">
                {unreadIds.length}
              </span>
            )}
          </button>
        ))}
      </div>

      {notifications.length === 0 ? (
        <EmptyState icon={Bell} title={t("emptyTitle")} body={t("emptyDescAll")} />
      ) : groups.length === 0 ? (
        <EmptyState icon={CheckCheck} title={t("caughtUp")} body={t("caughtUpDesc")} />
      ) : (
        <div className="space-y-6">
          {groups.map((group) => (
            <section key={group.day} aria-label={t(group.day)}>
              <h2 className="text-muted-foreground mb-2 px-1 text-[11px] font-semibold tracking-wide uppercase">{t(group.day)}</h2>
              <ul className="bg-card ring-border/80 divide-border/70 divide-y overflow-hidden rounded-2xl ring-1">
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
                        className="hover:bg-muted/50 focus-visible:bg-muted/50 flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors duration-150 outline-none"
                      >
                        <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-xl", TYPE_TONE[n.type] ?? "bg-muted text-muted-foreground", !isUnread && "opacity-70")}>
                          <Icon className="size-[18px]" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className={cn("min-w-0 flex-1 truncate text-[14px]", isUnread ? "text-foreground font-semibold" : "text-foreground/80 font-medium")}>
                              {n.title}
                            </span>
                            <span className="text-muted-foreground shrink-0 text-[12px] tabular-nums">
                              {group.day === "earlier" ? format.dateTime(new Date(n.created_at), { month: "short", day: "numeric" }) : format.dateTime(new Date(n.created_at), { hour: "numeric", minute: "2-digit" })}
                            </span>
                          </span>
                          {n.body && <span className="text-muted-foreground mt-0.5 block truncate text-[13px]">{n.body}</span>}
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
