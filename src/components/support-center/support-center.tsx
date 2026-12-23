"use client";

// The /support page: every Khaga Support conversation the viewer may see, in full. Three columns on wide
// screens (list, thread, details); below xl the details open in a sheet, and below lg one column at a time
// (the list, or the picked thread with Back). It reads the same /api/support/* routes as the panel, so who
// sees what is unchanged: a member sees the threads they started, owners and admins also their teammates'
// (read only). Search, status, topic and Mine / Everyone filter in the browser over the rows the server
// returned (at most 50); nothing typed here leaves the browser. The selected conversation is the only
// thing in the URL (?c=<uuid>).

import { SlidingPill } from '@/components/ui/sliding-pill';
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { MessageSquareText, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useMatchMedia } from "@/hooks/use-match-media";
import { SUPPORT_TOPICS, type SupportTopic } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
import { ConversationRow, FOCUS } from "@/components/support/conversation-row";
import {
  NO_FILTER, filterConversations, groupConversations, type SupportBucket, type SupportFilter,
} from "@/components/support/support-buckets";
import { supportApi, type SupportConversationView, type SupportThread } from "@/components/support/support-api";
import { refreshSupport, useSupport } from "@/components/support/support-store";
import { ArticleView, POLL_MS, ThreadView, usePoll } from "@/components/support/support-thread";
import { TicketDetails } from "./ticket-details";

const SUPPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** GET /api/support/conversations returns at most this many, newest first. */
const LIST_LIMIT = 50;
const BUCKETS: readonly SupportBucket[] = ["waiting", "open", "resolved"];
const noop = () => undefined;

export function SupportCenter() {
  const t = useTranslations("KhagaSupport");
  const { enabled } = useSupport();
  if (enabled === null) return <PageLoading />;
  if (!enabled) return <EmptyState icon={MessageSquareText} title={t("page.off")} />;
  return <SupportCenterOn />;
}

function SupportCenterOn() {
  const t = useTranslations("KhagaSupport");
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const raw = params.get("c");
  const selected = raw !== null && SUPPORT_ID.test(raw) ? raw.toLowerCase() : null;
  const wide = useMatchMedia("(min-width: 1280px)");

  const [list, setList] = useState<SupportConversationView[] | null>(null);
  const [listError, setListError] = useState(false);
  const [filter, setFilter] = useState<SupportFilter>(NO_FILTER);
  const [asking, setAsking] = useState(false);
  const [thread, setThread] = useState<SupportThread | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [article, setArticle] = useState<string | null>(null);
  // The thread a first send just created, shown at once instead of loading it again.
  const [created, setCreated] = useState<SupportThread | null>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const focusComposer = useRef(false);

  const go = useCallback((id: string | null, push = false) => {
    const href = id ? `${pathname}?c=${id}` : pathname;
    if (push) router.push(href, { scroll: false });
    else router.replace(href, { scroll: false });
  }, [pathname, router]);

  // An id that is not a uuid is dropped from the URL.
  useEffect(() => { if (raw !== null && selected === null) go(null); }, [raw, selected, go]);

  const refreshList = useCallback(() => {
    supportApi.list().then((r) => { setList(r.conversations); setListError(false); }, () => setListError(true));
  }, []);
  usePoll(refreshList, POLL_MS, true);

  // The thread the open ThreadView loaded: fills the details, and keeps its list row current at once
  // (a "Mark resolved" moves it to Resolved without waiting for the next poll).
  const onThread = useCallback((next: SupportThread | null) => {
    setThread(next);
    if (!next) return;
    setList((prev) => prev?.map((c) => (c.id === next.conversation.id ? next.conversation : c)) ?? prev);
  }, []);
  const onSeen = useCallback(() => { refreshSupport(); refreshList(); }, [refreshList]);
  const onMissing = useCallback(() => go(null), [go]);

  const pick = (id: string) => {
    setAsking(false);
    if (id === threadId) return;
    setThread(null);
    go(id, true);
  };
  const ask = () => { setAsking(true); setCreated(null); setThread(null); go(null); };
  const back = () => { setAsking(false); setThread(null); go(null); };

  const textarea = () => composerRef.current?.querySelector("textarea") ?? null;
  const reply = () => {
    if (wide) { textarea()?.focus(); return; }
    focusComposer.current = true;
    setDetailsOpen(false);
  };

  // Counts per status over the rows the other filters keep.
  const others = useMemo(() => filterConversations(list ?? [], { ...filter, status: "all" }), [list, filter]);
  const counts = useMemo(() => groupConversations(others), [others]);
  const shown = useMemo(() => filterConversations(list ?? [], filter), [list, filter]);
  const groups = useMemo(() => groupConversations(shown), [shown]);
  const teammates = !!list?.some((c) => !c.own);
  const filtered = filter.query.trim() !== "" || filter.status !== "all" || filter.topic !== "all" || filter.scope !== "everyone";
  // A question asked here stays in the thread column once sent (its id arrives in the URL just after).
  const threadId = asking ? created?.conversation.id ?? null : selected;
  const showThread = asking || selected !== null;
  // Nothing asked yet: one empty state, without filters or an empty second column.
  const none = list?.length === 0 && !showThread;
  const current = thread && thread.conversation.id === threadId ? thread : null;

  const rows = (items: SupportConversationView[], labelledBy?: string) => (
    <ul className="flex flex-col gap-0.5" data-support-redact="" aria-labelledby={labelledBy}>
      {items.map((c) => (
        <li key={c.id}><ConversationRow c={c} onOpen={() => pick(c.id)} showPreview selected={c.id === selected} /></li>
      ))}
    </ul>
  );

  const listBody = listError && !list ? <InlineError message={t("loadFailed")} onRetry={refreshList} />
    : !list ? <PageLoading rows={5} />
    : list.length === 0 ? (
      <EmptyState icon={MessageSquareText} title={t("noMessages")} body={t("noMessagesHint")} />
    ) : shown.length === 0 ? (
      <EmptyState icon={Search} title={t("page.noMatch")}
        action={<Button variant="outline" onClick={() => setFilter(NO_FILTER)} className="min-h-11 sm:min-h-9">{t("page.clear")}</Button>} />
    ) : filter.status !== "all" ? rows(shown) : (
      <>
        {BUCKETS.map((b) => groups[b].length > 0 && (
          <section key={b} className="mb-2" data-testid={`support-group-${b}`}>
            <h3 id={`support-group-${b}`} className="text-muted-foreground flex items-center gap-1.5 px-3 pt-2 pb-1 text-xs font-semibold">
              {b === "waiting" ? t("ticket.waiting") : b === "open" ? t("groups.open") : t("ticket.resolved")}
              <span className="tabular-nums">{groups[b].length}</span>
            </h3>
            {rows(groups[b], `support-group-${b}`)}
          </section>
        ))}
      </>
    );

  const details = current && <TicketDetails thread={current} onReply={reply} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title={t("page.title")} className="mb-4"
        subtitle={t("page.subtitle")}
        primaryAction={!none && !(asking && !created) && <Button onClick={ask} data-testid="support-ask" className="min-h-11 sm:min-h-9">{t("ask")}</Button>} />

      {none ? (
        <EmptyState icon={MessageSquareText} title={t("noMessages")} body={t("noMessagesHint")} className="m-auto"
          action={<Button onClick={ask} data-testid="support-ask" className="min-h-11 sm:min-h-9">{t("ask")}</Button>} />
      ) : (
      <div className="bg-card flex min-h-0 flex-1 overflow-hidden rounded-2xl ring-1 ring-black/[0.06] dark:ring-white/10">
        {/* List */}
        <section data-support-area="support.list" aria-label={t("tabs.messages")}
          className={cn("min-h-0 w-full min-w-0 flex-col lg:w-[320px] lg:shrink-0 lg:border-r xl:w-[340px]", showThread ? "hidden lg:flex" : "flex")}>
          <div data-support-area="support.filters" className="border-border/70 flex shrink-0 flex-col gap-2 border-b p-3">
            <Input type="search" value={filter.query} maxLength={200} onChange={(e) => setFilter({ ...filter, query: e.target.value })}
              placeholder={t("page.search")} aria-label={t("page.search")} data-testid="support-search" className="min-h-11 sm:min-h-9" />
            <div role="tablist" aria-label={t("page.statusLabel")} data-testid="support-status"
              className="bg-muted relative flex max-w-full gap-0.5 overflow-x-auto rounded-xl p-[3px] [scrollbar-width:none]">
              <SlidingPill />
              {(["all", ...BUCKETS] as const).map((s) => {
                const on = filter.status === s;
                const count = s === "all" ? others.length : counts[s].length;
                return (
                  <button key={s} type="button" role="tab" aria-selected={on} onClick={() => setFilter({ ...filter, status: s })}
                    data-value={s}
                    className={cn("flex min-h-11 shrink-0 items-center gap-1 rounded-[9px] px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors sm:min-h-8", FOCUS,
                      on ? "bg-card text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]" : "text-muted-foreground hover:text-foreground")}>
                    {s === "all" ? t("page.all") : s === "waiting" ? t("ticket.waiting") : s === "open" ? t("groups.open") : t("ticket.resolved")}
                    <span className="tabular-nums opacity-70">{count}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select value={filter.topic} onChange={(e) => setFilter({ ...filter, topic: e.target.value as SupportTopic | "all" })}
                aria-label={t("page.topicLabel")} data-testid="support-topic"
                className={cn("border-input bg-background min-h-11 min-w-0 flex-1 rounded-lg border px-2 text-[13px] sm:min-h-8 dark:bg-input/30", FOCUS)}>
                <option value="all">{t("page.topicAll")}</option>
                {SUPPORT_TOPICS.map((topic) => <option key={topic} value={topic}>{t(`topic.${topic}`)}</option>)}
              </select>
              {teammates && (
                <div role="radiogroup" aria-label={t("page.scopeLabel")} data-testid="support-scope" className="bg-muted relative flex shrink-0 gap-0.5 rounded-lg p-[3px]">
                  <SlidingPill />
                  {(["mine", "everyone"] as const).map((s) => (
                    <button key={s} type="button" role="radio" aria-checked={filter.scope === s} onClick={() => setFilter({ ...filter, scope: s })}
                      className={cn("min-h-11 rounded-md px-2.5 text-[12px] font-medium sm:min-h-7", FOCUS,
                        filter.scope === s ? "bg-card text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]" : "text-muted-foreground hover:text-foreground")}>
                      {t(`page.${s}`)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-2">
            {listBody}
            {list && list.length >= LIST_LIMIT && !filtered && (
              <p className="text-muted-foreground px-3 py-3 text-center text-[12px]">{t("page.limit")}</p>
            )}
          </div>
        </section>

        {/* Thread */}
        <section data-support-area="support.thread" data-support-redact=""
          className={cn("min-h-0 min-w-0 flex-1 flex-col", showThread ? "flex" : "hidden lg:flex")}>
          {showThread ? (
            <ThreadView
              key={threadId ?? "new"} id={threadId} initial={created && created.conversation.id === threadId ? created : undefined} notes={[]} variant="page"
              onClose={back} onBack={back} onSentNotes={noop} onSeen={onSeen} onThread={onThread} onMissing={onMissing}
              onCreated={(id, initial) => { setCreated(initial); go(id); refreshList(); }}
              onArticle={setArticle} onDetails={() => setDetailsOpen(true)} composerRef={composerRef}
            />
          ) : (
            <EmptyState icon={MessageSquareText} title={t("page.pick")} body={t("page.pickHint")} className="m-auto" />
          )}
        </section>

        {/* Details (xl and up; below, the sheet) */}
        {wide && (
          <aside aria-label={t("ticketDetails.title")} className="slim-scroll border-border/70 min-h-0 w-[320px] shrink-0 overflow-y-auto border-l p-4">
            {details}
          </aside>
        )}
      </div>
      )}

      {!wide && (
        <Sheet open={detailsOpen && !!current} onOpenChange={setDetailsOpen}>
          <SheetContent side="right" className="slim-scroll overflow-y-auto p-4"
            finalFocus={() => {
              if (!focusComposer.current) return true;
              focusComposer.current = false;
              return textarea() ?? true;
            }}>
            <SheetTitle className="sr-only">{t("ticketDetails.title")}</SheetTitle>
            {details}
          </SheetContent>
        </Sheet>
      )}

      <Sheet open={article !== null} onOpenChange={(open) => { if (!open) setArticle(null); }}>
        <SheetContent side="right" size="md" showCloseButton={false} className="gap-0 p-0">
          <SheetTitle className="sr-only">{t("help")}</SheetTitle>
          {article && (
            <ArticleView id={article} onBack={() => setArticle(null)} onClose={() => setArticle(null)}
              onAsk={() => { setArticle(null); ask(); }} />
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
