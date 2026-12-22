"use client";

/**
 * Online store → Discounts: every coupon, automatic discount, discount rule and gift rule in one list, with search and
 * filters. Creating, editing and copying open the same forms store settings uses, one at a time in place of the list.
 * Admins change; agents read (the APIs and RLS enforce the same rule).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { BadgePercent, ChevronLeft, MoreHorizontal, Plus, Search } from "lucide-react";

import { useCan } from "@/hooks/use-can";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { authFetch } from "@/lib/auth/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { PageHeader } from "@/components/ui/page-header";
import { RowPlaceholders } from "@/components/commerce/orders/list-states";
import { AutoDiscounts, Coupons } from "@/components/commerce/settings/discounts";
import { DiscountRules, GiftRules, usePickers } from "@/components/commerce/settings/price-rules-panel";
import { storeApi } from "@/components/commerce/settings/settings-api";
import { formatMoney } from "@/lib/format/money";
import {
  activeBody, canDeleteDiscount, DISCOUNT_PATHS, DISCOUNT_STATUSES, DISCOUNT_TYPES, discountRow, filterDiscounts,
  type DiscountItem, type DiscountRow, type DiscountStatus, type DiscountType, type DiscountUsage,
} from "@/lib/commerce/discount-list";

async function getJson<T>(url: string, key: string): Promise<T> {
  const res = await authFetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return ((await res.json()) as Record<string, T>)[key];
}

async function loadAll(): Promise<{ currency: string | null; rows: DiscountRow[] }> {
  const settings = await storeApi.settings();
  if (!settings.ok) throw new Error("settings");
  const currency = settings.value.configured ? settings.value.currency : null;
  if (!currency) return { currency, rows: [] };
  const list = async <V,>(type: DiscountType, key: string) =>
    (await getJson<V[]>(`/api/commerce/${DISCOUNT_PATHS[type]}`, key)).map((item) => ({ type, item }) as unknown as DiscountItem);
  const [coupons, autos, rules, gifts, usage] = await Promise.all([
    list("coupon", "coupons"), list("auto", "discounts"), list("rule", "discount_rules"), list("gift", "gift_rules"),
    getJson<DiscountUsage>("/api/commerce/discounts/usage", "usage"),
  ]);
  const now = new Date();
  return { currency, rows: [...coupons, ...autos, ...rules, ...gifts].map((r) => discountRow(r, usage, now)) };
}

type Editing = { type: DiscountType; row: DiscountRow | null; copy: boolean };

export function DiscountsScreen() {
  const t = useTranslations("Commerce.discountsPage");
  const te = useTranslations("Commerce.settings.errors");
  const locale = useLocale();
  const { formatWith } = useWorkspaceTime();
  const canEdit = useCan("edit-settings");
  const [data, setData] = useState<{ currency: string | null; rows: DiscountRow[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [type, setType] = useState<DiscountType | "">("");
  const [status, setStatus] = useState<DiscountStatus | "">("");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<DiscountRow | null>(null);

  const reload = useCallback(() => {
    loadAll().then((d) => { setData(d); setFailed(false); }).catch(() => setFailed(true));
  }, []);
  useEffect(reload, [reload]);

  const shown = useMemo(() => filterDiscounts(data?.rows ?? [], { search, type, status }), [data, search, type, status]);

  async function change(row: DiscountRow, method: "PATCH" | "DELETE", body?: Record<string, unknown>) {
    const res = await authFetch(`/api/commerce/${DISCOUNT_PATHS[row.type]}/${encodeURIComponent(row.item.id)}`,
      { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) }).catch(() => null);
    if (!res?.ok) {
      const json = (await res?.json().catch(() => null)) as { error?: string } | null;
      toast.error(json?.error ?? te("invalid"));
    }
    reload();
  }

  const money = (minor: number) => formatMoney(minor, data?.currency ?? "INR", { locale });
  const describe = (row: DiscountRow): string => {
    if (row.type === "coupon") return row.item.kind === "percent" ? t("percentOff", { percent: row.item.value / 100 }) : t("amountOff", { amount: money(row.item.value) });
    if (row.type === "rule") return row.item.kind === "percent" ? t("percentOff", { percent: row.item.value / 100 }) : t("amountOff", { amount: money(row.item.value) });
    if (row.type === "gift") return row.item.gift_name ? t("freeGift", { name: row.item.gift_name }) : "";
    const a = row.item;
    if (a.kind === "free_shipping_over") return t("freeShipping", { amount: money(a.min_subtotal_minor) });
    if (a.kind === "buy_x_get_y") return t("buyGet", { buy: a.buy_qty ?? 0, get: a.get_qty ?? 0 });
    return a.percent_bps !== null ? t("percentOff", { percent: a.percent_bps / 100 }) : t("amountOff", { amount: money(a.amount_minor ?? 0) });
  };
  const day = (value: string) => formatWith(value, { dateStyle: "medium" });
  const dates = (row: DiscountRow): string => {
    const { starts_at, ends_at } = row.item;
    if (starts_at && ends_at) return t("between", { from: day(starts_at), to: day(ends_at) });
    if (starts_at) return t("from", { date: day(starts_at) });
    if (ends_at) return t("until", { date: day(ends_at) });
    return t("noEnd");
  };

  if (editing && data?.currency) {
    const item = editing.row?.item ?? null;
    const close = (saved: boolean) => { setEditing(null); if (saved) reload(); };
    const props = { currency: data.currency, canEdit };
    const editor = <V,>() => ({ item: item as V | null, copy: editing.copy, onClose: close });
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4" data-support-area="commerce.discounts">
        <Button variant="ghost" className="min-h-11 sm:min-h-9" onClick={() => setEditing(null)}>
          <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden /> {t("title")}
        </Button>
        {editing.type === "coupon" ? <Coupons {...props} editor={editor()} />
          : editing.type === "auto" ? <AutoDiscounts {...props} editor={editor()} />
            : <RuleForm type={editing.type} {...props} item={item} copy={editing.copy} onClose={close} />}
      </div>
    );
  }

  const newItems = DISCOUNT_TYPES.map((key) => (
    <DropdownMenuItem key={key} onClick={() => setEditing({ type: key, row: null, copy: false })}>{t(`types.${key}`)}</DropdownMenuItem>
  ));

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5" data-support-area="commerce.discounts">
      <PageHeader className="mb-0" title={t("title")}
        primaryAction={canEdit && data?.currency ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button className="min-h-11 sm:min-h-9" />}>
              <Plus className="size-4" aria-hidden /> {t("new")}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-48">{newItems}</DropdownMenuContent>
          </DropdownMenu>
        ) : undefined} />

      {failed ? <InlineError message={t("loadError")} onRetry={reload} />
        : !data ? <RowPlaceholders label={t("loading")} />
          : !data.currency ? (
            <EmptyState icon={BadgePercent} title={t("needsSetup")}
              action={<Link href="/commerce/settings?section=general" className="text-sm font-medium text-primary hover:underline">{t("openSettings")}</Link>} />
          ) : (
            <>
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem_10rem]">
                <div className="relative min-w-0">
                  <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                  <Input value={search} maxLength={80} onChange={(e) => setSearch(e.target.value)} aria-label={t("search")} placeholder={t("search")} className="min-h-11 ps-8 sm:min-h-9" />
                </div>
                <OptionSelect aria-label={t("filterType")} value={type} onValueChange={(v) => setType(v as DiscountType | "")}
                  options={[{ value: "", label: t("allTypes") }, ...DISCOUNT_TYPES.map((k) => ({ value: k, label: t(`types.${k}`) }))]} />
                <OptionSelect aria-label={t("filterStatus")} value={status} onValueChange={(v) => setStatus(v as DiscountStatus | "")}
                  options={[{ value: "", label: t("allStatuses") }, ...DISCOUNT_STATUSES.map((k) => ({ value: k, label: t(`statuses.${k}`) }))]} />
              </div>

              {shown.length === 0 ? (
                <EmptyState icon={BadgePercent} title={data.rows.length ? t("noMatches") : t("empty")} />
              ) : (
                <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                  {shown.map((row) => (
                    <li key={`${row.type}-${row.item.id}`} className="flex items-start gap-3 px-4 py-3">
                      <div className="min-w-0 flex-1">
                        <p className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 break-words text-sm font-medium">{row.title}</span>
                          <Badge variant={row.status === "active" ? "default" : "outline"}>{t(`statuses.${row.status}`)}</Badge>
                        </p>
                        <p className="break-words text-sm text-muted-foreground">{[t(`types.${row.type}`), describe(row)].filter(Boolean).join(" · ")}</p>
                        <p className="text-xs text-muted-foreground">
                          {row.type === "coupon" && row.item.max_redemptions !== null
                            ? t("usedOf", { count: row.uses, max: row.item.max_redemptions }) : t("used", { count: row.uses })} · {dates(row)}
                        </p>
                      </div>
                      {canEdit && (
                        <DropdownMenu>
                          <DropdownMenuTrigger aria-label={t("actions", { name: row.title })}
                            className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary sm:size-8">
                            <MoreHorizontal className="size-4" aria-hidden />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-auto min-w-40">
                            <DropdownMenuItem onClick={() => setEditing({ type: row.type, row, copy: false })}>{t("edit")}</DropdownMenuItem>
                            <DropdownMenuItem onClick={() => void change(row, "PATCH", activeBody(row, !row.item.active))}>{row.item.active ? t("pause") : t("resume")}</DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setEditing({ type: row.type, row, copy: true })}>{t("duplicate")}</DropdownMenuItem>
                            {canDeleteDiscount(row) && <DropdownMenuItem variant="destructive" onClick={() => setDeleting(row)}>{t("delete")}</DropdownMenuItem>}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-muted-foreground">{t("keptNote")}</p>
            </>
          )}

      <ConfirmDialog open={deleting !== null} onOpenChange={(v) => { if (!v) setDeleting(null); }} destructive
        title={t("deleteTitle", { name: deleting?.title ?? "" })} body={t("deleteBody")} confirmLabel={t("delete")}
        onConfirm={async () => { if (deleting) await change(deleting, "DELETE"); }} />
    </div>
  );
}

/** Discount and gift rule forms need the pickers, loaded only while one is open. */
function RuleForm({ type, currency, canEdit, item, copy, onClose }: {
  type: "rule" | "gift"; currency: string; canEdit: boolean; item: DiscountRow["item"] | null; copy: boolean; onClose: (saved: boolean) => void;
}) {
  const { pickers } = usePickers();
  const props = { currency, canEdit, pickers };
  const editor = <V,>() => ({ item: item as V | null, copy, onClose });
  return type === "rule" ? <DiscountRules {...props} editor={editor()} /> : <GiftRules {...props} editor={editor()} />;
}
