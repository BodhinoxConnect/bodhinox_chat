"use client";

/**
 * Commerce -> Reviews (store plan Phase 3): the ratings buyers gave on WhatsApp after
 * delivery. A new review is pending; an admin publishes it to the public product page or
 * hides it. Agents read. The list holds the buyer's first-name initial only. Status sits in the one
 * Filters panel (Awaiting approval first) with stars and product; search looks in the words and the product's name. Each review's
 * Publish, Hide and Reply share one "..." menu; the reply is public, under the review on the shop. Admins also import a file of
 * reviews (reviews-import.tsx, behind REVIEW_TOOLS_ENABLED); those say "Imported".
 */
import { useCallback, useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Eye, EyeOff, MoreHorizontal, Reply, Star } from "lucide-react";
import { useCan } from "@/hooks/use-can";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { OptionSelect } from "@/components/ui/option-select";
import { FilterChips, FilterField, FiltersPanel } from "@/components/commerce/filter-panel";
import type { ReviewView } from "@/lib/commerce/review-data";
import type { ReviewStatus } from "@/lib/commerce/reviews";
import { PageHeader } from "@/components/ui/page-header";
import { StateBadge } from "@/components/commerce/orders/state-badge";
import { InlineError } from "@/components/ui/inline-error";
import { PageLoading } from "@/components/ui/page-loading";
import { EmptyState } from "@/components/ui/empty-state";
import { GroupedList } from "@/components/ui/grouped-list";
import { ReviewsImport } from "./reviews-import";

const FILTERS = ["all", "pending", "published", "hidden"] as const;
type Filter = (typeof FILTERS)[number];

interface Page { reviews: ReviewView[]; next: string | null; products?: Array<{ id: string; name: string }> }
interface Narrow { q: string; rating: string; product: string }

async function load(status: Filter, narrow: Narrow, before: string | null): Promise<Page | null> {
  const params = new URLSearchParams();
  if (status !== "all") params.set("status", status);
  if (narrow.q) params.set("q", narrow.q);
  if (narrow.rating) params.set("rating", narrow.rating);
  if (narrow.product) params.set("product", narrow.product);
  if (before) params.set("before", before);
  const res = await authFetch(`/api/commerce/reviews?${params}`, { cache: "no-store" });
  const json = (await res.json().catch(() => null)) as Page | null;
  return res.ok && json && Array.isArray(json.reviews) ? json : null;
}

export function ReviewsPanel() {
  const t = useTranslations("Commerce.reviews");
  const format = useFormatter();
  const canModerate = useCan("edit-settings");
  const [filter, setFilter] = useState<Filter>("pending");
  const [reviews, setReviews] = useState<ReviewView[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [narrow, setNarrow] = useState<Narrow>({ q: "", rating: "", product: "" });
  const [products, setProducts] = useState<Array<{ id: string; name: string }>>([]);
  /** The review being answered and the words typed so far. */
  const [answer, setAnswer] = useState<{ id: string; text: string } | null>(null);
  // Typing waits a moment before it searches.
  useEffect(() => {
    const timer = setTimeout(() => setNarrow((n) => (n.q === search.trim() ? n : { ...n, q: search.trim() })), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const reload = useCallback(async (status: Filter, by: Narrow) => {
    setLoading(true);
    setFailed(false);
    try {
      const page = await load(status, by, null);
      if (page) { setReviews(page.reviews); setNext(page.next); if (page.products) setProducts(page.products); } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void reload(filter, narrow); }, [filter, narrow, reload]);

  async function more() {
    if (!next) return;
    setLoading(true);
    try {
      const page = await load(filter, narrow, next);
      if (page) { setReviews((r) => [...r, ...page.reviews]); setNext(page.next); } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  async function moderate(id: string, change: { status: Exclude<ReviewStatus, "pending"> } | { reply: string | null }, done: string) {
    setBusy(id);
    try {
      const res = await authFetch(`/api/commerce/reviews/${encodeURIComponent(id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
      });
      if (!res.ok) return void toast.error(t("saveError"));
      toast.success(done);
      setAnswer(null);
      await reload(filter, narrow);
    } catch {
      toast.error(t("saveError"));
    } finally {
      setBusy(null);
    }
  }

  const clear = () => { setFilter("all"); setNarrow((n) => ({ ...n, rating: "", product: "" })); };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5" data-support-area="commerce.reviews">
      <PageHeader className="mb-0" titleInBar title={t("title")}>
        <Input type="search" value={search} maxLength={100} aria-label={t("search")} placeholder={t("search")} className="min-w-0 flex-1 sm:w-56 sm:flex-none"
          onChange={(e) => setSearch(e.target.value)} />
        <FiltersPanel count={[filter !== "all", narrow.rating, narrow.product].filter(Boolean).length} onClear={clear}>
          <FilterField label={t("filter")}>
            <OptionSelect aria-label={t("filter")} value={filter} onValueChange={(v) => setFilter(v as Filter)}
              options={FILTERS.map((f) => ({ value: f, label: t(`filters.${f}`) }))} />
          </FilterField>
          <FilterField label={t("rating")}>
            <OptionSelect aria-label={t("rating")} value={narrow.rating} onValueChange={(v) => setNarrow((n) => ({ ...n, rating: v }))}
              options={[{ value: "", label: t("filters.all") }, ...["5", "4", "3", "2", "1"].map((v) => ({ value: v, label: t("stars", { rating: Number(v) }) }))]} />
          </FilterField>
          <FilterField label={t("product")}>
            <OptionSelect aria-label={t("product")} value={narrow.product} onValueChange={(v) => setNarrow((n) => ({ ...n, product: v }))}
              options={[{ value: "", label: t("filters.all") }, ...products.map((p) => ({ value: p.id, label: p.name }))]} />
          </FilterField>
        </FiltersPanel>
        {canModerate && <ReviewsImport onChanged={() => void reload(filter, narrow)} />}
      </PageHeader>
      <FilterChips chips={[
        ...(filter === "all" ? [] : [{ key: "status", label: t(`filters.${filter}`), clear: () => setFilter("all") }]),
        ...(narrow.rating ? [{ key: "rating", label: t("stars", { rating: Number(narrow.rating) }), clear: () => setNarrow((n) => ({ ...n, rating: "" })) }] : []),
        ...(narrow.product ? [{ key: "product", label: products.find((p) => p.id === narrow.product)?.name ?? t("product"), clear: () => setNarrow((n) => ({ ...n, product: "" })) }] : []),
      ]} onClearAll={clear} />
      {failed && <InlineError message={t("loadError")} onRetry={() => void reload(filter, narrow)} />}
      {loading && <PageLoading rows={3} />}
      {!loading && !failed && reviews.length === 0 && <EmptyState icon={Star} title={t(narrow.q || narrow.rating || narrow.product ? "noMatch" : "empty")} />}
      {reviews.length > 0 && (
      <GroupedList>
        {reviews.map((r) => (
          <div key={r.id} className="border-separator not-first:border-t">
              <div className="flex flex-col gap-2 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium">{r.product_name}</p>
                  <div className="flex items-center gap-1">
                    {r.imported && <StateBadge tone="neutral">{t("imported")}</StateBadge>}
                    <StateBadge tone={r.status === "pending" ? "warn" : "neutral"}>{t(`status.${r.status}`)}</StateBadge>
                    {canModerate && (
                      <DropdownMenu>
                        <DropdownMenuTrigger aria-label={t("actions")} disabled={busy === r.id}
                          className="-mr-2 inline-flex size-11 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 sm:size-8">
                          <MoreHorizontal className="h-4 w-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-44">
                          {r.status !== "published" && (
                            <DropdownMenuItem onClick={() => void moderate(r.id, { status: "published" }, t("published"))}><Eye className="h-4 w-4" /> {t("publish")}</DropdownMenuItem>
                          )}
                          {r.status !== "hidden" && (
                            <DropdownMenuItem onClick={() => void moderate(r.id, { status: "hidden" }, t("hidden"))}><EyeOff className="h-4 w-4" /> {t("hide")}</DropdownMenuItem>
                          )}
                          <DropdownMenuItem onClick={() => setAnswer({ id: r.id, text: r.reply ?? "" })}><Reply className="h-4 w-4" /> {t(r.reply ? "editReply" : "reply")}</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                </div>
                <p className="flex items-center gap-2 text-sm">
                  <span aria-label={t("stars", { rating: r.rating })} role="img" className="text-amber-500">{"★".repeat(r.rating)}{"☆".repeat(5 - r.rating)}</span>
                  <span className="text-xs text-muted-foreground">
                    {r.reviewer ?? t("customer")} · {format.dateTime(new Date(r.created_at), { dateStyle: "medium" })}
                  </span>
                </p>
                {r.body ? <p className="whitespace-pre-line break-words text-sm">{r.body}</p> : <p className="text-sm text-muted-foreground">{t("noText")}</p>}
                {answer?.id === r.id ? (
                  <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void moderate(r.id, { reply: answer.text.trim() || null }, t("replySaved")); }}>
                    <Label htmlFor={`reply-${r.id}`}>{t("replyLabel")}</Label>
                    <Textarea id={`reply-${r.id}`} rows={3} maxLength={1000} autoFocus value={answer.text} onChange={(e) => setAnswer({ id: r.id, text: e.target.value })} />
                    <p className="text-xs text-muted-foreground">{t("replyHint")}</p>
                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-8" onClick={() => setAnswer(null)}>{t("cancel")}</Button>
                      <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy === r.id}>{t("saveReply")}</Button>
                    </div>
                  </form>
                ) : r.reply ? (
                  <div className="border-s-2 border-border ps-3 text-sm">
                    <p className="text-xs font-medium text-muted-foreground">{t("replyLabel")}</p>
                    <p className="whitespace-pre-line break-words">{r.reply}</p>
                  </div>
                ) : null}
              </div>
          </div>
        ))}
      </GroupedList>
      )}
      {next && !loading && <Button variant="outline" onClick={() => void more()}>{t("loadMore")}</Button>}
    </div>
  );
}
