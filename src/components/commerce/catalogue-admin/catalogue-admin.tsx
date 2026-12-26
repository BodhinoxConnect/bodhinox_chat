"use client";

/**
 * Products (design section 6): the products Bodhinox sells, with categories,
 * collections and stock (inventory, locations and purchase orders in one tab)
 * on one switch; the Meta catalogue link opens as a panel on Products (its
 * "..." menu). Agents and above read;
 * admins edit (the API and RLS enforce it, the screen only hides controls).
 * Prices are integer minor units in the store currency.
 *
 * Products (batch 4): adding or editing opens the one-page product form in a
 * sheet; a single-variant product's price and stock edit in place (saved on
 * Enter or leaving the field, shown at once and put back if refused); chosen
 * rows go Live, Hidden, archived or into a category with one server call.
 */

import { SlidingPill } from '@/components/ui/sliding-pill';
import { type ReactNode, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Archive, ArchiveRestore, ChevronLeft, ChevronRight, Copy, ExternalLink, Eye, EyeOff, LayoutGrid, Link2, List, MessageCircle, MoreHorizontal,
  Package, Pencil, Plus, Search, Store, Tag, Download, Upload,
} from "lucide-react";

type HeadActions = { moreActions?: PageHeaderAction[]; primaryAction?: ReactNode };
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan } from "@/hooks/use-can";
import { useFeature } from "@/hooks/use-feature";
import { CategoriesPanel } from "./categories-panel";
import { BulkEditDialog } from "./bulk-edit-dialog";
import { CollectionsPanel } from "./collections-panel";
import { InventoryPanel } from "./inventory-panel";
import { LocationsPanel } from "./locations-panel";
import { PurchaseOrdersPanel } from "./purchase-orders-panel";
import { MetaLinkPanel } from "./meta-link-panel";
import { NewArrivalsDialog } from "./new-arrivals-dialog";
import { CsvImportDialog } from "./csv-dialog";
import { PlatformImportDialog } from "./platform-import-dialog";
import { ProductSheet } from "./product-form";
import { moneyInput, moneyText, priceRange } from "./catalogue-format";
import {
  adjustInventory, archiveShopProduct, bulkProducts, downloadProductCsv, duplicateShopProduct, fetchCategories, fetchShopProducts,
  publishShopProduct, saveVariant, unpublishShopProduct,
  type ApiResult, type BulkAction, type ProductListFilter, type ProductPage, type ShopCategory, type ShopProductSummary,
} from "./catalogue-api";
import { OptionSelect } from "@/components/ui/option-select";
import { PageHeader, type PageHeaderAction } from "@/components/ui/page-header";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { EmptyState } from "@/components/ui/empty-state";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { InlineError } from "@/components/ui/inline-error";
import { PageLoading } from "@/components/ui/page-loading";
import { FilterChips, FilterField, FiltersPanel, type FilterChip } from "@/components/commerce/filter-panel";

const PAGE = 50;
// Four tabs at most (design standard): stock on hand, locations and purchase orders share "Stock";
// the Meta catalogue link is a panel on Products.
const TABS = ["products", "categories", "collections", "stock"] as const;
type Tab = (typeof TABS)[number];
/** Stock opens on the inventory list; Locations and Purchase orders open from its toolbar with a way back. */
type StockSection = "inventory" | "locations" | "purchaseOrders";

/** The translated message for a failed call (Commerce.catalogue.errors.<code>, else by HTTP status). */
export function useCatalogueError() {
  const t = useTranslations("Commerce.catalogue.errors");
  return useCallback((r: ApiResult<unknown>) => {
    if (r.ok) return "";
    if (r.code && t.has(r.code)) return t(r.code);
    if (r.status === 403) return t("forbidden");
    if (r.status === 429) return t("rate_limited");
    return t("generic");
  }, [t]);
}

export function StatusBadge({ status }: { status: ShopProductSummary["status"] }) {
  const t = useTranslations("Commerce.catalogue.statuses");
  return <Badge variant={status === "published" ? "default" : status === "archived" ? "outline" : "secondary"}>{t(status)}</Badge>;
}

/**
 * The one visibility control for a shop product: Live (published) or Hidden (draft). An archived
 * product shows its badge instead; Restore lives in its menu.
 */
export function VisibilityControl({ status, disabled, onChange }: {
  status: ShopProductSummary["status"];
  disabled?: boolean;
  onChange: (next: "published" | "draft") => void;
}) {
  const t = useTranslations("Commerce.catalogue.statuses");
  if (status === "archived") return <StatusBadge status={status} />;
  return (
    <div className="relative inline-flex rounded-xl bg-muted p-[3px]" role="radiogroup" aria-label={t("visibility")}>
      <SlidingPill />
      {(["published", "draft"] as const).map((v) => (
        <button key={v} type="button" role="radio" aria-checked={status === v} disabled={disabled}
          onClick={() => { if (status !== v) onChange(v); }}
          className={`inline-flex min-h-11 items-center rounded-[9px] px-3 text-sm transition-[background-color,color] duration-150 focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60 sm:min-h-[26px] ${
            status === v ? "bg-card font-medium text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-input" : "text-muted-foreground hover:text-foreground"}`}>
          {t(v)}
        </button>
      ))}
    </div>
  );
}

/** Draws the page title and tabs with the open tab's own actions beside them. */
export type CatalogueHead = (actions?: HeadActions) => ReactNode;

export function CatalogueAdmin() {
  const t = useTranslations("Commerce.catalogue");
  const [tab, setTab] = useState<Tab>("products");
  const [stockSection, setStockSection] = useState<StockSection>("inventory");
  const canManage = useCan("edit-settings");
  const canStock = useFeature("commerce.inventory") && canManage;
  // The page title (with the tab's own actions) and the tabs; the Products tab adds its menu and Add product.
  const head = (actions?: HeadActions) => (
    <PageHeader className="mb-0" titleInBar title={t("title")} {...actions}>
      <SegmentedControl aria-label={t("title")} value={tab} onValueChange={setTab}
        options={TABS.map((key) => ({ value: key, label: t(`tabs.${key}`) }))} />
    </PageHeader>
  );
  const StockPanel = stockSection === "locations" ? LocationsPanel : PurchaseOrdersPanel;
  return (
    <div className="space-y-5" data-support-area="commerce.catalogue">
      {tab === "stock" && stockSection !== "inventory" && head()}
      <div>
        {tab === "products" && <ProductsTab canManage={canManage} head={head} />}
        {tab === "categories" && <CategoriesPanel canManage={canManage} head={head} />}
        {tab === "collections" && <CollectionsPanel canManage={canManage} head={head} />}
        {tab === "stock" && (
          stockSection === "inventory" ? (
            <>
              {head({ primaryAction: (["locations", "purchaseOrders"] as const).map((key) => (
                <Button key={key} type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => setStockSection(key)}>{t(`tabs.${key}`)}</Button>
              )) })}
              <div className="mt-5"><InventoryPanel canManage={canStock} /></div>
            </>
          ) : (
            <StockPanel canManage={canStock} back={
              <span className="me-auto flex items-center gap-1">
                <Button type="button" variant="ghost" size="icon" aria-label={t("tabs.inventory")} title={t("tabs.inventory")} onClick={() => setStockSection("inventory")}>
                  <ChevronLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
                </Button>
                <h2 className="text-base font-semibold text-foreground">{t(`tabs.${stockSection}`)}</h2>
              </span>
            } />
          )
        )}
      </div>
    </div>
  );
}

function stockLabel(p: ShopProductSummary, t: ReturnType<typeof useTranslations>): string {
  if (p.tracked_count === 0) return p.untracked_count > 0 ? t("madeToOrder") : "—";
  return t("available", { count: p.available });
}

const VIEW_KEY = "bodhinox.catalogue.view";

/** Stock in words, coloured only when something needs doing. */
function stockText(p: ShopProductSummary, t: ReturnType<typeof useTranslations>): { text: string; tone: string } {
  if (p.tracked_count > 0 && p.available === 0 && p.untracked_count === 0) return { text: t("stock.out"), tone: "text-destructive" };
  if (p.low_count > 0) return { text: `${t("stock.low")} · ${p.single_on_hand ?? p.available}`, tone: "text-amber-700 dark:text-amber-300" };
  return { text: p.single_on_hand !== null ? t("available", { count: p.single_on_hand }) : stockLabel(p, t), tone: "text-muted-foreground" };
}

/** A value that turns into a field on click and saves on Enter or when the field is left; Escape cancels. */
function InlineEdit({ text, initial, label, inputMode, error, onCommit, className }: {
  className?: string; text: string; initial: string; label: string; inputMode: "decimal" | "numeric"; error?: string; onCommit: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initial);
  const done = (commit: boolean) => {
    setEditing(false);
    if (commit && value.trim() !== initial.trim()) onCommit(value.trim());
  };
  return (
    <span className={cn("inline-flex flex-col items-start", className)}>
      {editing ? (
        <Input autoFocus aria-label={label} inputMode={inputMode} value={value} className="h-8 w-24 tabular-nums"
          onChange={(e) => setValue(e.target.value)} onBlur={() => done(true)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); done(true); } if (e.key === "Escape") { e.preventDefault(); setValue(initial); setEditing(false); } }} />
      ) : (
        <button type="button" aria-label={label} onClick={() => { setValue(initial); setEditing(true); }}
          className="min-h-8 rounded-md px-1 -mx-1 text-left font-[inherit] tabular-nums hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary">
          {text}
        </button>
      )}
      {error && <span className="text-xs text-destructive" role="alert">{error}</span>}
    </span>
  );
}

function ProductsTab({ canManage, head }: { canManage: boolean; head: (actions?: HeadActions) => ReactNode }) {
  const t = useTranslations("Commerce.catalogue.products");
  const ts = useTranslations("Sales.products");
  const tl = useTranslations("Commerce.catalogue.list");
  const tStatus = useTranslations("Commerce.catalogue.statuses");
  const errorText = useCatalogueError();
  const locale = useLocale();
  const [filter, setFilter] = useState<ProductListFilter>({});
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ProductPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [categories, setCategories] = useState<ShopCategory[]>([]);
  const [allTotal, setAllTotal] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [view, setView] = useState<"grid" | "table">("grid");
  const [selected, setSelected] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [inlineError, setInlineError] = useState<Record<string, string>>({});
  // The product form sheet: undefined = closed, null = Add product, id = edit.
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  const mayCampaign = useFeature("campaigns.send");
  const mayStock = useFeature("commerce.inventory");
  const [arrivalsOpen, setArrivalsOpen] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  const [platformOpen, setPlatformOpen] = useState(false);
  // The Meta catalogue link panel: loaded only while open (it reads the whole link report).
  const [metaOpen, setMetaOpen] = useState(false);
  const tTabs = useTranslations("Commerce.catalogue.tabs");
  const tPlatform = useTranslations("Commerce.catalogue.platform");
  const tCsv = useTranslations("Commerce.catalogue.csv");
  const tNa = useTranslations("Commerce.catalogue.newArrivals");
  const exportCsv = async () => {
    const r = await downloadProductCsv();
    if (!r.ok) toast.error(errorText(r));
  };

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(VIEW_KEY);
      if (saved === "grid" || saved === "table") setView(saved);
    } catch { /* storage blocked: keep the grid */ }
  }, []);
  const chooseView = (next: "grid" | "table") => {
    setView(next);
    try { window.localStorage.setItem(VIEW_KEY, next); } catch { /* storage blocked */ }
  };

  useEffect(() => {
    fetchCategories().then((r) => { if (r.ok) setCategories(r.data.filter((c) => !c.archived)); });
  }, [reloadKey]);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchShopProducts({ ...filter, limit: PAGE, offset }).then((r) => {
        if (cancelled) return;
        setPage(r.ok ? r.data : { products: [], total: 0, currency: null, shop_url: null });
        setFailed(!r.ok);
        if (r.ok && !filter.categoryId && !filter.q && !filter.status && !filter.stock) setAllTotal(r.data.total);
      });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [filter, offset, reloadKey]);

  const update = (patch: ProductListFilter) => { setFilter((f) => ({ ...f, ...patch })); setOffset(0); setSelected([]); };
  const refresh = () => setReloadKey((k) => k + 1);
  const patchRow = (id: string, patch: Partial<ShopProductSummary>) =>
    setPage((pg) => (pg ? { ...pg, products: pg.products.map((x) => (x.id === id ? { ...x, ...patch } : x)) } : pg));

  async function act(p: ShopProductSummary, kind: "show" | "hide" | "duplicate" | "archive" | "restore") {
    setBusy(p.id);
    try {
      const r = kind === "show" ? await publishShopProduct(p.id, p.version)
        : kind === "hide" ? await unpublishShopProduct(p.id)
          : kind === "duplicate" ? await duplicateShopProduct(p.id, ts("copyName", { name: p.name }).slice(0, 200))
            : await archiveShopProduct(p.id, kind === "archive");
      if (!r.ok) { toast.error(errorText(r)); return; }
      toast.success(kind === "show" ? ts("shown", { name: p.name }) : kind === "hide" ? ts("hiddenToast", { name: p.name })
        : kind === "duplicate" ? ts("duplicated") : kind === "archive" ? ts("archived") : ts("restored"));
      refresh();
    } finally {
      setBusy(null);
    }
  }

  /** Price of a single-variant product: shown at once, put back with the reason when refused. */
  const commitPrice = async (p: ShopProductSummary, text: string) => {
    const currency = page?.currency ?? null;
    const minor = text === "" ? null : moneyInput(text, currency);
    if (minor === undefined || !p.single_variant_id) { setInlineError((e) => ({ ...e, [p.id]: tl("invalidPrice") })); return; }
    const before = { min_price_minor: p.min_price_minor, max_price_minor: p.max_price_minor };
    patchRow(p.id, { min_price_minor: minor, max_price_minor: minor });
    setInlineError(({ [p.id]: _, ...rest }) => { void _; return rest; });
    const r = await saveVariant(p.id, p.single_variant_id, { price_minor: minor });
    if (r.ok) patchRow(p.id, { version: r.data.version });
    else { patchRow(p.id, before); setInlineError((e) => ({ ...e, [p.id]: errorText(r) })); }
  };

  /** Units on hand of a single tracked variant, from the count shown (a sale meanwhile refuses it: stock_changed). */
  const commitStock = async (p: ShopProductSummary, text: string) => {
    const next = Number(text);
    if (!/^\d+$/.test(text) || next > 1_000_000 || p.single_on_hand === null || !p.single_variant_id) {
      setInlineError((e) => ({ ...e, [`${p.id}:stock`]: tl("invalidStock") }));
      return;
    }
    const delta = next - p.single_on_hand;
    if (delta === 0) return;
    const before = { single_on_hand: p.single_on_hand, available: p.available };
    patchRow(p.id, { single_on_hand: next, available: Math.max(p.available + delta, 0) });
    setInlineError(({ [`${p.id}:stock`]: _, ...rest }) => { void _; return rest; });
    const r = await adjustInventory(p.single_variant_id, { kind: "adjustment", delta, expected_on_hand: p.single_on_hand });
    if (r.ok) patchRow(p.id, { single_on_hand: r.data.onHand, available: Math.max(r.data.onHand - r.data.reserved, 0) });
    else { patchRow(p.id, before); setInlineError((e) => ({ ...e, [`${p.id}:stock`]: errorText(r) })); }
  };

  const runBulk = async (action: BulkAction, categoryId?: string | null) => {
    if (!selected.length) return;
    setBulkBusy(true);
    const r = await bulkProducts(action, selected, categoryId);
    setBulkBusy(false);
    if (!r.ok) { toast.error(errorText(r)); return; }
    if (r.data.skipped) toast.warning(tl("bulkPartly", { changed: r.data.changed, skipped: r.data.skipped }));
    else toast.success(tl("bulkDone", { count: r.data.changed }));
    setSelected([]);
    refresh();
  };

  const linkOf = (p: ShopProductSummary) => (page?.shop_url && p.status === "published" ? `${page.shop_url}/p/${p.id}` : null);
  const copyLink = async (url: string) => {
    try { await navigator.clipboard.writeText(url); toast.success(tl("linkCopied")); } catch { toast.error(tl("copyFailed")); }
  };

  const price = (p: ShopProductSummary) => priceRange(p.min_price_minor, p.max_price_minor, page?.currency ?? null, locale) ?? t("noPrice");
  const priceCell = (p: ShopProductSummary) => (canManage && p.single_variant_id && page?.currency ? (
    <InlineEdit className="font-medium" text={price(p)} initial={moneyText(p.min_price_minor, page.currency)} label={tl("editPrice", { name: p.name })} inputMode="decimal"
      error={inlineError[p.id]} onCommit={(v) => void commitPrice(p, v)} />
  ) : <span className="font-medium tabular-nums">{price(p)}</span>);
  const stockCell = (p: ShopProductSummary) => {
    const { text, tone } = stockText(p, t);
    return canManage && mayStock && p.single_on_hand !== null && p.status !== "archived" ? (
      <InlineEdit className={`text-xs ${tone}`} text={text} initial={String(p.single_on_hand)} label={`${tl("editStock", { name: p.name })}: ${text}`}
        inputMode="numeric" error={inlineError[`${p.id}:stock`]} onCommit={(v) => void commitStock(p, v)} />
    ) : <span className={`text-xs tabular-nums ${tone}`}>{text}</span>;
  };

  const open = (e: React.MouseEvent, p: ShopProductSummary) => {
    // A plain click opens the sheet; Ctrl/Cmd-click still opens the product page in a new tab.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    setEditing(p.id);
  };

  const menu = (p: ShopProductSummary) => {
    const link = linkOf(p);
    return (
      <DropdownMenu>
        <DropdownMenuTrigger aria-label={ts("productActions", { name: p.name })}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary sm:size-8">
          <MoreHorizontal className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onClick={() => setEditing(p.id)}><Pencil className="h-4 w-4" /> {ts("edit")}</DropdownMenuItem>
          {canManage && <DropdownMenuItem onClick={() => void act(p, "duplicate")}><Copy className="h-4 w-4" /> {ts("duplicate")}</DropdownMenuItem>}
          {link && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => window.open(link, "_blank", "noopener,noreferrer")}><ExternalLink className="h-4 w-4" /> {tl("openOnShop")}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => void copyLink(link)}><Link2 className="h-4 w-4" /> {tl("copyLink")}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(`${p.name} ${link}`)}`, "_blank", "noopener,noreferrer")}>
                <MessageCircle className="h-4 w-4" /> {tl("sendOnWhatsApp")}
              </DropdownMenuItem>
            </>
          )}
          {canManage && <DropdownMenuSeparator />}
          {canManage && (p.status === "archived"
            ? <DropdownMenuItem onClick={() => void act(p, "restore")}><ArchiveRestore className="h-4 w-4" /> {ts("restore")}</DropdownMenuItem>
            : <DropdownMenuItem variant="destructive" onClick={() => void act(p, "archive")}><Archive className="h-4 w-4" /> {ts("archive")}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  const activeSwitch = (p: ShopProductSummary) => (
    <Switch checked={p.status === "published"} disabled={!canManage || p.status === "archived" || busy === p.id}
      aria-label={ts("activeFor", { name: p.name })}
      onCheckedChange={(on) => void act(p, on ? "show" : "hide")} />
  );
  const pickBox = (p: ShopProductSummary) => (canManage ? (
    <Checkbox checked={selected.includes(p.id)} aria-label={tl("select", { name: p.name })}
      onCheckedChange={(on) => setSelected((ids) => (on ? [...ids.filter((x) => x !== p.id), p.id].slice(0, 100) : ids.filter((x) => x !== p.id)))} />
  ) : null);
  const pageIds = page?.products.map((p) => p.id) ?? [];
  const allPicked = pageIds.length > 0 && pageIds.every((id) => selected.includes(id));
  const pickPage = (
    <Checkbox checked={allPicked} aria-label={tl("selectPage")}
      onCheckedChange={(on) => setSelected((ids) => (on ? [...new Set([...ids, ...pageIds])].slice(0, 100) : ids.filter((x) => !pageIds.includes(x))))} />
  );
  const pickedProducts = page?.products.filter((p) => selected.includes(p.id)) ?? [];
  const statusOptions = [
    { value: "", label: t("activeStatuses") },
    { value: "draft", label: tStatus("draft") },
    { value: "published", label: tStatus("published") },
    { value: "archived", label: tStatus("archived") },
    { value: "all", label: t("allStatuses") },
  ];
  const stockOptions = [
    { value: "", label: t("allStock") },
    { value: "in_stock", label: t("stock.in_stock") },
    { value: "low", label: t("stock.low") },
    { value: "out", label: t("stock.out") },
  ];
  const categoryOptions = [
    { value: "", label: allTotal !== null ? `${ts("all")} (${allTotal})` : ts("all") },
    ...categories.map((c) => ({ value: c.id, label: `${c.parent_id ? `— ${c.name}` : c.name} (${c.product_count})` })),
  ];
  const clearFilters = () => update({ categoryId: undefined, status: undefined, stock: undefined });
  // What the Filters panel picked (a category, status other than the default, a stock level), each one removable.
  const chips: FilterChip[] = [
    ...(filter.categoryId ? [{ key: "category", label: categories.find((c) => c.id === filter.categoryId)?.name ?? t("categoryFilter"), clear: () => update({ categoryId: undefined }) }] : []),
    ...(filter.status ? [{ key: "status", label: statusOptions.find((o) => o.value === filter.status)?.label ?? "", clear: () => update({ status: undefined }) }] : []),
    ...(filter.stock ? [{ key: "stock", label: stockOptions.find((o) => o.value === filter.stock)?.label ?? "", clear: () => update({ stock: undefined }) }] : []),
  ];
  const arrivalsReady = pickedProducts.length > 0 && pickedProducts.length <= 10 && pickedProducts.every((p) => p.status === "published");

  // Its menu and Add product sit beside the page title, as on Orders and Leads.
  const header = head({
    moreActions: [
      ...(canManage ? [
        { label: tCsv("export"), icon: Download, onSelect: () => void exportCsv() },
        { label: tCsv("import"), icon: Upload, onSelect: () => setCsvOpen(true) },
        { label: tPlatform("open"), icon: Link2, onSelect: () => setPlatformOpen(true) },
      ] : []),
      { label: tTabs("meta"), icon: Store, onSelect: () => setMetaOpen(true) },
    ],
    primaryAction: canManage ? <Button className="min-h-11 sm:min-h-9" onClick={() => setEditing(null)}><Plus className="h-4 w-4" /> {t("create")}</Button> : undefined,
  });

  return (
    <div className="space-y-5">
    {header}
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-36 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={filter.q ?? ""} onChange={(e) => update({ q: e.target.value })} placeholder={t("search")} aria-label={t("search")} className="min-h-11 pl-8 sm:min-h-9" />
        </div>
        <FiltersPanel count={chips.length} onClear={clearFilters}>
          <FilterField label={t("categoryFilter")}>
            <OptionSelect aria-label={t("categoryFilter")} value={filter.categoryId ?? ""}
              onValueChange={(v) => update({ categoryId: v || undefined })} options={categoryOptions} />
          </FilterField>
          <FilterField label={t("statusFilter")}>
            <OptionSelect aria-label={t("statusFilter")} value={filter.status ?? ""}
              onValueChange={(v) => update({ status: (v || undefined) as ProductListFilter["status"] })} options={statusOptions} />
          </FilterField>
          <FilterField label={t("stockFilter")}>
            <OptionSelect aria-label={t("stockFilter")} value={filter.stock ?? ""}
              onValueChange={(v) => update({ stock: (v || undefined) as ProductListFilter["stock"] })} options={stockOptions} />
          </FilterField>
        </FiltersPanel>
        <span className="hidden flex-1 sm:block" />
        <SegmentedControl
          aria-label={ts("viewLabel")}
          value={view}
          onValueChange={chooseView}
          options={(["grid", "table"] as const).map((v) => ({
            value: v,
            label: <>{v === "grid" ? <LayoutGrid className="h-4 w-4" aria-hidden /> : <List className="h-4 w-4" aria-hidden />}<span className="sr-only">{v === "grid" ? ts("gridView") : ts("tableView")}</span></>,
          }))}
        />
      </div>
      <FilterChips chips={chips} onClearAll={clearFilters} />

      {canManage && selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-muted px-3 py-2 text-sm">
          <label className="me-auto flex min-h-8 items-center gap-2" title={tl("selectPage")}>
            {pickPage}
            {tl("selected", { count: selected.length })}
          </label>
          <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => void runBulk("live")}><Eye className="h-4 w-4" /> {tl("bulkLive")}</Button>
          <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => void runBulk("hidden")}><EyeOff className="h-4 w-4" /> {tl("bulkHidden")}</Button>
          <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => setEditOpen(true)}>{tl("bulkEdit")}</Button>
          <DropdownMenu>
            <DropdownMenuTrigger disabled={bulkBusy} className={buttonVariants({ variant: "outline", size: "sm" })}>
              <Tag className="h-4 w-4" /> {tl("bulkCategory")}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-72 w-56 overflow-y-auto">
              <DropdownMenuItem onClick={() => void runBulk("category", null)}>{tl("noCategory")}</DropdownMenuItem>
              {categories.map((c) => (
                <DropdownMenuItem key={c.id} onClick={() => void runBulk("category", c.id)}>{c.parent_id ? `— ${c.name}` : c.name}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger aria-label={tl("moreBulk")} disabled={bulkBusy}
              className={buttonVariants({ variant: "outline", size: "icon-sm" })}>
              <MoreHorizontal className="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {arrivalsReady && mayCampaign && <DropdownMenuItem onClick={() => setArrivalsOpen(true)}>{tNa("action")}</DropdownMenuItem>}
              <DropdownMenuItem variant="destructive" onClick={() => void runBulk("archive")}><Archive className="h-4 w-4" /> {tl("bulkArchive")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button size="sm" variant="ghost" onClick={() => setSelected([])}>{tNa("clear")}</Button>
        </div>
      )}

      {page === null ? view === "table" ? <PageLoading /> : (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,150px),1fr))] gap-3 sm:grid-cols-[repeat(auto-fill,minmax(210px,1fr))]" aria-busy aria-label={t("loading")}>
          {Array.from({ length: 8 }, (_, i) => (
            <li key={i} className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="aspect-[16/10] animate-pulse bg-muted" />
              <div className="space-y-2 p-3"><div className="h-4 w-3/4 animate-pulse rounded bg-muted" /><div className="h-3 w-1/2 animate-pulse rounded bg-muted" /></div>
            </li>
          ))}
        </ul>
      ) : page.products.length === 0 ? (
        failed ? <InlineError message={t("loadError")} onRetry={refresh} /> : (
          <EmptyState
            icon={Package}
            title={filter.q || filter.status || filter.stock || filter.categoryId ? t("noMatches") : t("empty")}
            action={canManage ? <Button className="min-h-11 sm:min-h-9" variant="outline" onClick={() => setEditing(null)}><Plus className="h-4 w-4" /> {t("create")}</Button> : undefined}
          />
        )
      ) : (
        <>
          {view === "grid" ? (
            // Phones: one row per product with its picture at the start, as in the App Store's lists.
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(210px,1fr))]">
              {page.products.map((p) => (
                <li key={p.id} className={`relative flex min-w-0 overflow-hidden rounded-2xl border bg-card transition-shadow max-sm:items-start max-sm:gap-3 max-sm:p-3 sm:flex-col duration-150 hover:shadow-md ${
                  selected.includes(p.id) ? "border-primary" : "border-border"} ${p.status === "archived" ? "opacity-70" : ""}`}>
                  <Link href={`/commerce/catalogue/${p.id}`} onClick={(e) => open(e, p)} className="block focus-visible:outline-2 focus-visible:outline-primary max-sm:w-20 max-sm:shrink-0 max-sm:overflow-hidden max-sm:rounded-2xl" aria-label={p.name}>
                    {p.image_url ? (
                      // eslint-disable-next-line @next/next/no-img-element -- seller-provided https or library images, not optimisable here
                      <img src={p.image_url} alt="" className={`aspect-square w-full object-cover sm:aspect-[16/10] ${p.status === "published" ? "" : "grayscale-[0.6]"}`} loading="lazy" referrerPolicy="no-referrer" />
                    ) : (
                      <span className="flex aspect-square w-full items-center justify-center bg-muted text-muted-foreground sm:aspect-[16/10]" aria-hidden><Package className="size-8" /></span>
                    )}
                  </Link>
                  {canManage && <span className="absolute start-2 top-2 inline-flex size-7 items-center justify-center rounded-lg bg-card/90 max-sm:start-4 max-sm:top-4">{pickBox(p)}</span>}
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:p-3">
                    <div className="flex items-start justify-between gap-1 sm:min-h-11">
                      <Link href={`/commerce/catalogue/${p.id}`} onClick={(e) => open(e, p)} title={p.name} className="line-clamp-2 min-w-0 pt-1 text-sm font-medium break-words text-foreground hover:underline">{p.name}</Link>
                      <span className="-me-1.5 -mt-1 shrink-0">{menu(p)}</span>
                    </div>
                    <span className="truncate text-xs text-muted-foreground">
                      {[p.category_name, t("variants", { count: p.variant_count })].filter(Boolean).join(" · ")}
                    </span>
                    <div className="mt-auto flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-sm">
                      {priceCell(p)}
                      {stockCell(p)}
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="text-xs text-muted-foreground">
                        {p.status === "published" ? tl("live") : p.status === "archived" ? tStatus("archived") : tl("hidden")}
                      </span>
                      {activeSwitch(p)}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table className="[&_td]:px-3.5 [&_td]:py-2.5 max-sm:[&_td]:px-2 max-sm:[&_th]:px-2">
                <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
                  <TableRow>
                    <TableHead className="w-px">{canManage ? pickPage : <span className="sr-only">{tNa("selectColumn")}</span>}</TableHead>
                    <TableHead>{t("colProduct")}</TableHead>
                    <TableHead className="max-sm:hidden">{t("colStatus")}</TableHead>
                    <TableHead className="text-right max-sm:hidden">{t("colPrice")}</TableHead>
                    <TableHead className="max-sm:hidden">{t("colStock")}</TableHead>
                    <TableHead><span className="sr-only">{ts("actionsColumn")}</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {page.products.map((p) => (
                    <TableRow key={p.id} data-state={selected.includes(p.id) ? "selected" : undefined}>
                      <TableCell className="w-px">{pickBox(p)}</TableCell>
                      <TableCell className="max-w-[20rem] max-sm:w-full max-sm:max-w-0">
                        <Link href={`/commerce/catalogue/${p.id}`} onClick={(e) => open(e, p)} className="flex items-center gap-3 hover:underline">
                          {p.image_url ? (
                            // eslint-disable-next-line @next/next/no-img-element -- seller-provided https or library images, not optimisable here
                            <img src={p.image_url} alt="" className="h-10 w-10 shrink-0 rounded-lg object-cover" loading="lazy" referrerPolicy="no-referrer" />
                          ) : (
                            <span className="h-10 w-10 shrink-0 rounded-lg bg-muted" aria-hidden />
                          )}
                          <span className="min-w-0">
                            <span className="block truncate font-medium text-foreground max-sm:line-clamp-2 max-sm:whitespace-normal">{p.name}</span>
                            <span className="block truncate max-sm:whitespace-normal text-xs text-muted-foreground">
                              {[p.category_name, t("variants", { count: p.variant_count })].filter(Boolean).join(" · ")}
                            </span>
                            {/* Phones: the figures under the name instead of columns off the edge. */}
                            <span className="block truncate max-sm:whitespace-normal text-xs text-muted-foreground tabular-nums sm:hidden">
                              <span className="font-medium text-foreground">{price(p)}</span> · {p.status === "published" ? stockText(p, t).text : p.status === "archived" ? tStatus("archived") : tl("hidden")}
                            </span>
                          </span>
                        </Link>
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {p.status === "archived" ? <StatusBadge status={p.status} /> : (
                          <span className="flex items-center gap-2">{activeSwitch(p)}<span className="text-xs text-muted-foreground">{p.status === "published" ? tl("live") : tl("hidden")}</span></span>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right max-sm:hidden">{priceCell(p)}</TableCell>
                      <TableCell className="max-sm:hidden">{stockCell(p)}</TableCell>
                      <TableCell className="w-px text-right">{menu(p)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{t("range", { from: offset + 1, to: offset + page.products.length, total: page.total })}</span>
            <div className="flex gap-1">
              <Button variant="ghost" size="icon-sm" aria-label={t("previous")} disabled={offset === 0} onClick={() => { setOffset(Math.max(offset - PAGE, 0)); setSelected([]); }}>
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Button variant="ghost" size="icon-sm" aria-label={t("next")} disabled={offset + page.products.length >= page.total} onClick={() => { setOffset(offset + PAGE); setSelected([]); }}>
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </>
      )}

      <Sheet open={metaOpen} onOpenChange={setMetaOpen}>
        <SheetContent size="lg" className="w-full gap-0">
          <SheetHeader>
            <SheetTitle>{tTabs("meta")}</SheetTitle>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto px-4 pb-4"><MetaLinkPanel canManage={canManage} /></div>
        </SheetContent>
      </Sheet>
      <CsvImportDialog open={csvOpen} onOpenChange={setCsvOpen} onDone={refresh} />
      <PlatformImportDialog open={platformOpen} onOpenChange={setPlatformOpen} onDone={refresh} />
      <NewArrivalsDialog open={arrivalsOpen} onOpenChange={setArrivalsOpen} productIds={pickedProducts.map((p) => p.id)} onDone={() => setSelected([])} />
      <BulkEditDialog open={editOpen} onOpenChange={setEditOpen} ids={selected} currency={page?.currency ?? null}
        onDone={() => { setSelected([]); refresh(); }} />
      <ProductSheet productId={editing ?? null} open={editing !== undefined} currency={page?.currency ?? null}
        onOpenChange={(o) => { if (!o) setEditing(undefined); }} onSaved={refresh} />
    </section>
    </div>
  );
}
