"use client";

/** Orders → Customers: contacts with orders, what they spent and when they last ordered. Each row opens the contact. */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, Search, Users } from "lucide-react";

import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { authFetch } from "@/lib/auth/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { PageHeader } from "@/components/ui/page-header";
import { RowPlaceholders } from "@/components/commerce/orders/list-states";
import { formatMoney } from "@/lib/format/money";
import type { CustomerSort, ShopCustomer } from "@/lib/commerce/shop-customers";

const SORTS: CustomerSort[] = ["recent", "spent", "orders"];
type Page = { customers: ShopCustomer[]; next_cursor: string | null; currency: string | null };

async function load(q: string, sort: CustomerSort, cursor: string | null): Promise<Page> {
  const params = new URLSearchParams({ sort, ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) });
  const res = await authFetch(`/api/commerce/shop-customers?${params}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`customers ${res.status}`);
  return (await res.json()) as Page;
}

export function ShopCustomers() {
  const t = useTranslations("Commerce.shopCustomers");
  const locale = useLocale();
  const { formatWith } = useWorkspaceTime();
  const [draft, setDraft] = useState("");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<CustomerSort>("recent");
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; page: Page | null } | null>(null);
  const [more, setMore] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setQ(draft.trim()), 300);
    return () => clearTimeout(timer);
  }, [draft]);

  // An answer for an older search or sort reads as still loading.
  const key = `${q}|${sort}|${attempt}`;
  useEffect(() => {
    let live = true;
    load(q, sort, null).then((page) => { if (live) setAnswer({ key, page }); }).catch(() => { if (live) setAnswer({ key, page: null }); });
    return () => { live = false; };
  }, [q, sort, key]);
  const loading = answer?.key !== key;
  const page = loading ? null : answer.page;
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  async function loadMore() {
    if (!page?.next_cursor) return;
    setMore(true);
    try {
      const next = await load(q, sort, page.next_cursor);
      // Not over the answer to a newer search.
      setAnswer((now) => (now?.key === key ? { key, page: { ...next, customers: [...page.customers, ...next.customers] } } : now));
    } catch {
      toast.error(t("loadError"));
    } finally {
      setMore(false);
    }
  }

  const money = (minor: number) => (page?.currency ? formatMoney(minor, page.currency, { locale }) : "–");

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5" data-support-area="commerce.customers">
      <PageHeader className="mb-0" title={t("title")} />
      <div className="grid gap-2 sm:grid-cols-[minmax(0,20rem)_12rem]">
        <div className="relative min-w-0">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input value={draft} maxLength={80} onChange={(e) => setDraft(e.target.value)} aria-label={t("search")} placeholder={t("search")} className="min-h-11 ps-8 sm:min-h-9" />
        </div>
        <OptionSelect aria-label={t("sort")} value={sort} onValueChange={(v) => setSort(v as CustomerSort)}
          options={SORTS.map((s) => ({ value: s, label: t(`sorts.${s}`) }))} />
      </div>
      {loading ? <RowPlaceholders label={t("loading")} />
        : !page ? <InlineError message={t("loadError")} onRetry={retry} />
          : page.customers.length === 0 ? <EmptyState icon={Users} title={q ? t("noMatches") : t("empty")} />
            : (
              <ul className="divide-y overflow-hidden rounded-xl border bg-card" data-support-redact="">
                {page.customers.map((c) => (
                  <li key={c.contact.id}>
                    <Link href={`/contacts?contact=${c.contact.id}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 hover:bg-muted/60">
                      <span className="min-w-0 flex-1 basis-52">
                        <span className="block break-words text-sm font-medium">{c.contact.name || c.contact.phone || t("unknown")}</span>
                        {c.contact.name && c.contact.phone && <span className="block text-xs text-muted-foreground" dir="ltr">{c.contact.phone}</span>}
                        {c.tags.length > 0 && (
                          <span className="mt-1 flex flex-wrap gap-1">{c.tags.map((tag) => <Badge key={tag} variant="outline">{tag}</Badge>)}</span>
                        )}
                      </span>
                      <span className="text-sm sm:text-end">
                        <span className="block font-medium tabular-nums">{t("spent", { amount: money(c.spent_minor) })}</span>
                        <span className="block text-xs text-muted-foreground">{t("orders", { count: c.orders })} · {t("average", { amount: money(c.average_minor) })}</span>
                        <span className="block text-xs text-muted-foreground">{t("lastOrder", { date: formatWith(c.last_order_at, { dateStyle: "medium" }) })}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
      {page?.next_cursor && (
        <div className="flex justify-center">
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={more} onClick={() => void loadMore()}>
            {more && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}
