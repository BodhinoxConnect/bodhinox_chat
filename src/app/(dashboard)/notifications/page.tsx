"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/data/client";
import { useAlertList } from "@/hooks/use-alert-list";
import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { useUnreadNotifications } from "@/hooks/use-unread-notifications";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import type { Notification } from "@/types";
import { Archive, Bell, CheckCheck, Loader2 } from "lucide-react";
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
import { ANY_TIME } from "@/components/notifications/alert-pages";
import { ArchiveButton, NotificationFilters, focusAfterArchive } from "@/components/notifications/notifications-panel";

export default function NotificationsPage() {
  const t = useTranslations("Notifications");
  const format = useFormatter();
  const router = useRouter();
  const { accountId } = useAuth();
  // A03 (INBOX_FIND_TOOLS_ENABLED): archive, the Archived filter and older alerts. Without it the page is as before.
  const channels = useWorkspaceChannels();
  const findTools = channels.data?.findTools === true;
  const ready = !!channels.data || !channels.loading;
  const canArchive = useCan("send-messages") && findTools;
  const unreadCount = useUnreadNotifications();
  const active = useAlertList(accountId, findTools ? "active" : "all");
  const archived = useAlertList(accountId, "archived");
  const { rows: notifications, load, edit } = active;
  const listRef = useRef<HTMLDivElement>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [archivingAll, setArchivingAll] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const inArchive = findTools && filter === "archived";
  const current = inArchive ? archived : active;

  useEffect(() => {
    if (ready) load();
  }, [load, ready]);
  const loadArchived = archived.load;
  useEffect(() => {
    if (inArchive) loadArchived();
  }, [inArchive, loadArchived]);

  // Realtime — new assignments appear without a refresh, and a
  // "mark all read" fired from another tab/device stays in sync here.
  const changeActive = active.change;
  const changeArchived = archived.change;
  useEffect(() => {
    const db = createClient();
    const channel = db
      .channel("notifications-page")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications" },
        (payload) => {
          changeActive(payload);
          changeArchived(payload);
        },
      )
      .subscribe();

    return () => {
      db.removeChannel(channel);
    };
  }, [changeActive, changeArchived]);

  const markRead = useCallback(
    async (id: string) => {
      // Optimistic — the row is already visually "read" by the time the
      // request lands, so the UI doesn't wait on the round-trip.
      edit((n) => (n.id === id && !n.read_at ? { ...n, read_at: new Date().toISOString() } : n));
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
    [load, edit, t],
  );

  const handleClick = useCallback(
    (n: Notification) => {
      if (!n.read_at) markRead(n.id);
      const href = notificationHref(n);
      if (href) router.push(href);
    },
    [markRead, router],
  );

  // With older pages an unread one may not be on screen yet: the bell knows.
  const anyUnread = (notifications?.some((n) => !n.read_at) ?? false) || (findTools && unreadCount > 0);

  const markAllRead = useCallback(async () => {
    if (!anyUnread) return;
    setMarkingAll(true);
    const now = new Date().toISOString();
    edit((n) => (n.read_at ? n : { ...n, read_at: now }));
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
  }, [anyUnread, load, edit, t]);

  // Off the screen at once, back in their place when the server refuses.
  const archive = async (rows: Notification[], one: boolean) => {
    active.hide(rows);
    const now = new Date().toISOString();
    const table = createClient().from("notifications");
    const { error: updateErr } = await (one ? table.update({ archived_at: now, read_at: now }).eq("id", rows[0].id)
      : table.update({ archived_at: now }).gt("read_at", ANY_TIME).is("archived_at", null));
    if (updateErr) {
      active.restore(rows);
      toast.error(t(one ? "archive.failed" : "archive.allFailed"));
    } else if (!one || (active.more && notifications?.length === 1)) {
      if (!one) active.forget(rows);
      void load(); // the next alerts take their place
    }
  };
  const archiveAllRead = async () => {
    setArchivingAll(true);
    await archive((notifications ?? []).filter((n) => n.read_at), false);
    setArchivingAll(false);
  };

  // The keyboard goes on at the first alert added, or at the list when the button is gone.
  const [focusOn, setFocusOn] = useState<{ id: string | null } | null>(null);
  useEffect(() => {
    if (focusOn) ((focusOn.id && document.getElementById(`alert-row-${focusOn.id}`)) || listRef.current)?.focus({ preventScroll: true });
  }, [focusOn]);
  const showOlder = async () => {
    const { id, more, failed } = await current.older((n) => matchesFilter(n, filter));
    if (failed) toast.error(t("archive.olderFailed"));
    else if (id || !more) setFocusOn({ id });
  };

  if (active.error && notifications === null) {
    return (
      <InlineError
        message={t("loadFailed")}
        onRetry={() => {
          active.setError(false);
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
  const rows = current.rows ?? [];
  const shown = rows.filter((n) => matchesFilter(n, filter));
  const groups = (["today", "yesterday", "earlier"] as const)
    .map((day) => ({ day, items: shown.filter((n) => dayOf(n.created_at) === day) }))
    .filter((group) => group.items.length > 0);

  return (
    <div className="mx-auto w-full max-w-3xl" data-support-area="notifications.page">
      <PageHeader
        title={t("title")}
        subtitle={t("descriptionAll")}
        moreActions={canArchive && !inArchive ? [{
          label: t("archive.allRead"),
          icon: Archive,
          disabled: archivingAll || !(active.more || notifications.some((n) => n.read_at)),
          onSelect: () => void archiveAllRead(),
        }] : undefined}
        primaryAction={inArchive ? undefined : (
          <Button
            variant="outline"
            aria-label={t("markAllRead")}
            className="min-h-11 rounded-full max-sm:w-11 max-sm:px-0 sm:min-h-8"
            disabled={!anyUnread || markingAll}
            onClick={markAllRead}
          >
            {markingAll ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <CheckCheck className="h-4 w-4" />
            )}
            <span className="max-sm:hidden">{t("markAllRead")}</span>
          </Button>
        )}
      />

      {/* All, Unread and each kind of notification, as chips. */}
      <NotificationFilters notifications={notifications} value={filter} onChange={setFilter} archived={findTools} className="mb-5 max-w-xl" />

      <div ref={listRef} tabIndex={findTools ? -1 : undefined} className="outline-none">
      {inArchive && current.rows === null ? (
        current.error ? <InlineError message={t("loadFailed")} onRetry={() => { archived.setError(false); void loadArchived(); }} /> : <PageLoading rows={8} />
      ) : inArchive && rows.length === 0 ? (
        <EmptyState icon={Archive} title={t("archive.empty")} />
      ) : rows.length === 0 && !current.more ? (
        <EmptyState icon={Bell} title={t("emptyTitle")} body={t("emptyDescAll")} />
      ) : groups.length === 0 ? (
        <EmptyState icon={CheckCheck} title={filter === "unread" ? t("caughtUp") : t("nothingHere")} body={filter === "unread" ? t("caughtUpDesc") : undefined} />
      ) : (
        <div className="space-y-6" data-support-area="notifications.list">
          {groups.map((group) => (
            <section key={group.day} aria-label={t(group.day)}>
              <h2 className="text-muted-foreground mb-2 px-1 text-xs font-semibold">{t(group.day)}</h2>
              <ul className="bg-card ring-border/80 divide-border/70 divide-y overflow-hidden rounded-2xl ring-1" data-support-redact="">
                {group.items.map((n) => {
                  const Icon = TYPE_ICON[n.type] ?? Bell;
                  const typeLabel = n.type in TYPE_ICON ? t(`types.${n.type}`) : null;
                  const isUnread = !n.read_at;
                  return (
                    <li key={n.id} className={canArchive && !inArchive ? "flex items-start" : undefined}>
                      <button
                        id={findTools ? `alert-row-${n.id}` : undefined}
                        type="button"
                        onClick={() => handleClick(n)}
                        data-unread={isUnread ? "true" : undefined}
                        className="hover:bg-muted/50 focus-visible:bg-muted/50 flex w-full min-w-0 items-start gap-3 px-4 py-3.5 text-start transition-colors duration-150 outline-none"
                      >
                        {/* The kind is the icon's tooltip: as a line under the text it said the title again. */}
                        <span aria-hidden title={typeLabel ?? undefined} data-notification-type={n.type} className={cn("grid size-9 shrink-0 place-items-center rounded-xl", TYPE_TONE[n.type] ?? "bg-muted text-muted-foreground", !isUnread && "opacity-70")}>
                          <Icon className="size-[18px]" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span id={canArchive ? `alert-${n.id}` : undefined} className={cn("customer-text min-w-0 flex-1 text-[14px] break-words", isUnread ? "text-foreground font-semibold" : "text-foreground/80 font-medium")}>
                              {stripBidi(n.title)}
                            </span>
                            <span className="text-muted-foreground shrink-0 text-[12px] tabular-nums">
                              {group.day === "earlier" ? format.dateTime(new Date(n.created_at), { month: "short", day: "numeric" }) : format.dateTime(new Date(n.created_at), { hour: "numeric", minute: "2-digit" })}
                            </span>
                          </span>
                          {n.body && <span className="customer-text text-muted-foreground mt-0.5 line-clamp-2 text-[13px]">{stripBidi(n.body)}</span>}
                        </span>
                        {isUnread && <span role="img" aria-label={t("unread")} className="bg-primary mt-1.5 block size-2 shrink-0 rounded-full" />}
                      </button>
                      {canArchive && !inArchive && (
                        <ArchiveButton alertId={n.id} titleId={`alert-${n.id}`} className="me-2 mt-2.5"
                          onClick={() => { focusAfterArchive(listRef.current, shown, n.id); void archive([n], true); }} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
      {current.more && (
        <div className="mt-4 flex justify-center">
          {/* Not disabled while it loads: the keyboard would lose its place. */}
          <Button variant="outline" aria-busy={current.loadingOlder} data-show-older="" onClick={() => void showOlder()}>
            {current.loadingOlder && <Loader2 className="animate-spin" />}
            {t("archive.older")}
          </Button>
        </div>
      )}
      </div>
    </div>
  );
}
