"use client";

/**
 * Commerce -> Online store -> Blog: the shop's articles, searched and filtered by status, each opening in the editor on the same page.
 * Admins write; agents read (the API and RLS enforce the same rule). There are at most 500, so the list arrives whole.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronRight, FileText, Search } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useCan } from "@/hooks/use-can";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { FeatureLocked } from "@/components/billing/feature-locked";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { GroupedList } from "@/components/ui/grouped-list";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import type { PostListItem, PostStatus } from "@/lib/commerce/shop-posts";
import { PostEditor } from "./post-editor";

const STATUSES = ["all", "published", "scheduled", "draft"] as const;

export function PostsPanel() {
  const t = useTranslations("Commerce.posts");
  const canEdit = useCan("edit-settings");
  const { formatDate: format } = useWorkspaceTime();
  const [data, setData] = useState<{ posts: PostListItem[]; handle: string } | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed" | "locked">("loading");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"all" | PostStatus>("all");
  /** The open post: an id, "new", or none (the list). */
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await authFetch("/api/commerce/posts", { cache: "no-store" }).catch(() => null);
    // 402: the plan does not include the online store.
    if (res?.status === 402) return setState("locked");
    if (!res?.ok) return setState("failed");
    setData((await res.json()) as { posts: PostListItem[]; handle: string });
    setState("ready");
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the answer, not in the effect
  useEffect(() => { void load(); }, [load]);

  if (state === "locked") return <FeatureLocked feature="storefront" />;
  if (open) return <PostEditor id={open === "new" ? null : open} handle={data?.handle ?? ""} canEdit={canEdit} onClose={() => { setOpen(null); void load(); }} />;

  const words = query.trim().toLowerCase();
  const shown = (data?.posts ?? []).filter((p) => (status === "all" || p.status === status) && (!words || p.title.toLowerCase().includes(words)));

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5" data-support-area="commerce.store">
      <PageHeader className="mb-0" title={t("title")}
        primaryAction={canEdit && <Button type="button" className="min-h-11 sm:min-h-9" disabled={state !== "ready"} onClick={() => setOpen("new")}>{t("add")}</Button>}>
        <div className="flex w-full flex-wrap gap-2">
          <div className="relative min-w-0 flex-1 basis-52">
            <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input type="search" className="ps-8" aria-label={t("search")} placeholder={t("search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <OptionSelect fit aria-label={t("statusLabel")} value={status} onValueChange={(v) => setStatus(v as "all" | PostStatus)}
            options={STATUSES.map((s) => ({ value: s, label: t(`status.${s}`) }))} />
        </div>
      </PageHeader>
      {!canEdit && <p className="text-sm text-muted-foreground">{t("readOnly")}</p>}
      {state === "failed" && <InlineError message={t("loadError")} onRetry={() => { setState("loading"); void load(); }} />}
      {state === "loading" && <PageLoading rows={3} />}
      {state === "ready" && shown.length === 0 && (
        <EmptyState icon={FileText} title={t(data?.posts.length ? "noMatch" : "empty")} body={data?.posts.length ? undefined : t("emptyHint")} />
      )}
      {state === "ready" && shown.length > 0 && (
        <GroupedList>
          {shown.map((post) => (
            <div key={post.id} className="border-separator not-first:border-t">
              <button type="button" onClick={() => setOpen(post.id)} className="flex min-h-11 w-full items-center gap-3 px-4 py-3 text-start hover:bg-muted/60">
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium">{post.title}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t(`status.${post.status}`)} · {post.publishedAt ? format(post.publishedAt) : t("changed", { date: format(post.updatedAt) })}
                  </span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
              </button>
            </div>
          ))}
        </GroupedList>
      )}
    </div>
  );
}
