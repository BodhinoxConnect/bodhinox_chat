"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  Banknote, Download, Eye, FileText, Link2, Loader2, MoreHorizontal, Plus, Printer, Search, Send, Settings2, ShoppingBag, Truck, Undo2, X,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { useCan } from "@/hooks/use-can";
import { useAreaAccess } from "@/hooks/use-area";
import { useFeature } from "@/hooks/use-feature";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { useMatchMedia } from "@/hooks/use-match-media";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { FilterChips, FilterField, FiltersPanel, type FilterChip } from "@/components/commerce/filter-panel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney } from "@/lib/format/money";
import { ORDER_SOURCES, ORDER_STATUSES, type OrderSource, type OrderStatus } from "@/lib/commerce/order-format";
import type { OrderListItem } from "./order-api";
import {
  BULK_DISPATCH_MAX, DATE_PRESETS, dateRangeFor, exportOrders, listOrders, PAYMENT_FILTERS, type DatePreset, type OrderQuery, type PaymentFilter,
} from "./orders-list-api";
import { OrderSheet, type OrderIntent } from "./order-view";
import { NewOrderDialog } from "./new-order-dialog";
import { rowOffers, type RowOffers } from "./order-row-offers";
import { OrderRiskBadge } from "./order-risk-badge";
import { OrderSettingsDialog } from "./order-settings-dialog";
import {
  closedUnpaid, COD_CONFIRM_TONE, FULFILMENT_TONE, fulfilmentState, orderRef, PAYMENT_TONE, paymentState,
} from "@/lib/commerce/order-state";
import { isStoreOrderSource } from "@/lib/commerce/store-order";
import { FinishedBadge } from "./finished-badge";
import { StateBadge } from "./state-badge";
import { BulkDispatchSheet, type BulkOrder } from "./bulk-dispatch-sheet";
import { RowPlaceholders } from "./list-states";
import { InlineError } from "@/components/ui/inline-error";
import { QuotesList } from "./quotes-list";
import { ReturnsQueue } from "./returns-queue";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { GroupedList, GroupedListRow } from "@/components/ui/grouped-list";
import { DatePicker } from "@/components/ui/date-picker";

const CASH_DUE = "cash_due";
const EMPTY: ReadonlySet<string> = new Set();
const TABS = ["orders", "returns", "quotes"] as const;
type Tab = (typeof TABS)[number];

/**
 * Orders: one switch between the order list (search and one Filters panel run on the server, with a count and the
 * matching CSV export), the returns queue and the quotes sent. Admins can select orders to create courier shipments or print labels in bulk.
 */
export function OrdersList({ banners, aiSource = false }: { banners?: ReactNode; aiSource?: boolean } = {}) {
  const { isOpen } = useAreaAccess();
  const mayCreate = useFeature("commerce.checkout");
  const t = useTranslations("Commerce.orders");
  const tl = useTranslations("Commerce.orders.listing");
  const ts = useTranslations("Sales.orders");
  const canAct = useCan("send-messages");
  const canAdmin = useCan("edit-settings");
  const canCreate = canAct && mayCreate;

  const [tab, setTab] = useState<Tab>("orders");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creating, setCreating] = useState<"order" | "quote" | null>(null);
  const [open, setOpen] = useState<{ id: string; intent: OrderIntent | null } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [exportQuery, setExportQuery] = useState<OrderQuery>({});
  const [exporting, setExporting] = useState(false);

  const refresh = useCallback(() => setReloadKey((k) => k + 1), []);
  const openOrder = useCallback((id: string, intent: OrderIntent | null = null) => setOpen({ id, intent }), []);

  // Admins download the server-built CSV (formula-safe, masking-aware) for exactly the list's filters.
  const runExport = async () => {
    setExporting(true);
    const res = await exportOrders(exportQuery).catch(() => null);
    setExporting(false);
    if (!res || !res.ok) toast.error(res?.status === 429 ? tl("exportThrottled") : ts("exportFailed"));
    else if (res.truncated) toast.warning(tl("exportTruncated", { rows: res.rows }));
    else toast.success(tl("exportDone", { rows: res.rows }));
  };

  return (
    <div className="space-y-5" data-support-area="commerce.orders">
      <PageHeader
        className="mb-0"
        titleInBar
        title={t("title")}
        moreActions={[
          ...(canCreate ? [tab === "quotes"
            ? { label: ts("newOrder"), icon: Plus, onSelect: () => setCreating("order") }
            : { label: t("quote.open"), icon: FileText, onSelect: () => setCreating("quote") }] : []),
          ...(canAdmin ? [
            ...(isOpen("/commerce/orders/counter") ? [{ label: t("counter.open"), icon: ShoppingBag, href: "/commerce/orders/counter" }] : []),
            { label: t("exportCsv"), icon: exporting ? Loader2 : Download, disabled: exporting, onSelect: () => void runExport() },
          ] : []),
          ...(canAct ? [{ label: t("settings.open"), icon: Settings2, onSelect: () => setSettingsOpen(true) }] : []),
        ]}
        primaryAction={canCreate ? (
          <Button className="min-h-11 sm:min-h-9" onClick={() => setCreating(tab === "quotes" ? "quote" : "order")}>
            <Plus className="h-4 w-4" />
            {tab === "quotes" ? t("quote.open") : ts("newOrder")}
          </Button>
        ) : undefined}
      >
        <SegmentedControl aria-label={t("title")} value={tab} onValueChange={setTab}
          options={TABS.map((key) => ({ value: key, label: tl(`tabs.${key}`) }))} />
      </PageHeader>

      {tab !== "quotes" && banners}

      {tab === "orders" && (
        <OrdersTab reloadKey={reloadKey} aiSource={aiSource} onOpenOrder={openOrder} onNewOrder={() => setCreating("order")} onQueryChange={setExportQuery} />
      )}
      {tab === "returns" && <ReturnsQueue reloadKey={reloadKey} onOpenOrder={(id) => openOrder(id)} />}
      {tab === "quotes" && <QuotesList reloadKey={reloadKey} onNewQuote={() => setCreating("quote")} />}

      {settingsOpen && <OrderSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />}
      {canCreate && (
        <NewOrderDialog open={creating !== null} mode={creating ?? "order"} onOpenChange={(v) => !v && setCreating(null)}
          onCreated={(order) => { refresh(); openOrder(order.id); }} />
      )}
      <OrderSheet orderId={open?.id ?? null} open={open !== null} intent={open?.intent ?? null} onOpenChange={(v) => { if (!v) setOpen(null); }} onChanged={refresh} />
    </div>
  );
}

/** The filtered order list, paged by "Load more", with row selection for bulk dispatch (admins). */
function OrdersTab({ reloadKey, aiSource, onOpenOrder, onNewOrder, onQueryChange }: {
  reloadKey: number;
  aiSource: boolean;
  onOpenOrder: (id: string, intent?: OrderIntent | null) => void;
  onNewOrder: () => void;
  onQueryChange: (query: OrderQuery) => void;
}) {
  const t = useTranslations("Commerce.orders");
  const tl = useTranslations("Commerce.orders.listing");
  const ts = useTranslations("Sales.orders");
  const tSource = useTranslations("Commerce.orders.sources");
  const tp = useTranslations("Commerce.packingSlip");
  const tStatus = useTranslations("Commerce.orders.statuses");
  const format = useFormatter();
  const locale = useLocale();
  const canAct = useCan("send-messages");
  const canAdmin = useCan("edit-settings");
  const mayCreate = useFeature("commerce.checkout");
  // Phones get grouped rows; the table (and its sideways scroll) starts at the sm breakpoint.
  const wide = useMatchMedia("(min-width: 640px)");

  const [status, setStatus] = useState<OrderStatus | "">("");
  const [source, setSource] = useState<OrderSource | "">("");
  const [payment, setPayment] = useState<PaymentFilter | typeof CASH_DUE | "">("");
  const [datePreset, setDatePreset] = useState<DatePreset>("any");
  // Search stays in the bar; status, payment, date, source, COD and tag live in the one Filters panel.
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [codConfirmation, setCodConfirmation] = useState<"pending" | "declined" | "">("");
  const [tag, setTag] = useState("");
  const [draft, setDraft] = useState("");
  const [q, setQ] = useState("");
  const [orders, setOrders] = useState<OrderListItem[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Which request the shown rows (or the failure) answer: an older answer reads as still loading.
  const [answered, setAnswered] = useState<{ key: string; failed: boolean } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // The selection belongs to one list: a new filter or reload starts empty.
  const [selection, setSelection] = useState<{ key: string; ids: ReadonlySet<string> } | null>(null);
  const [bulk, setBulk] = useState<{ action: "create" | "labels"; orders: BulkOrder[] } | null>(null);

  // Presets and custom days are whole days in the workspace time zone.
  const { timeZone } = useWorkspaceTime();
  const range = useMemo(() => dateRangeFor(datePreset, { from: customFrom, to: customTo }, timeZone), [datePreset, customFrom, customTo, timeZone]);
  const query = useMemo<OrderQuery>(() => ({
    status, source, q, tag, codConfirmation,
    payment: payment === CASH_DUE ? "" : payment, cashDue: payment === CASH_DUE, from: range.from, to: range.to,
  }), [status, source, q, tag, codConfirmation, payment, range]);

  useEffect(() => { onQueryChange(query); }, [query, onQueryChange]);

  const key = `${JSON.stringify(query)}|${reloadKey}|${attempt}`;
  const loading = answered?.key !== key;
  const failed = !loading && answered?.failed === true;
  const selected = selection?.key === key ? selection.ids : EMPTY;
  const setSelected = (ids: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>)) =>
    setSelection((prev) => ({ key, ids: typeof ids === "function" ? ids(prev?.key === key ? prev.ids : EMPTY) : ids }));

  useEffect(() => {
    let cancelled = false;
    listOrders(query)
      .then((page) => {
        if (cancelled) return;
        setOrders(page.orders);
        setTotal(page.total);
        setCursor(page.next_cursor);
        setAnswered({ key, failed: false });
      })
      .catch(() => !cancelled && setAnswered({ key, failed: true }));
    return () => {
      cancelled = true;
    };
  }, [query, key]);

  const loadMore = useCallback(async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await listOrders({ ...query, cursor });
      setOrders((prev) => [...prev, ...page.orders.filter((o) => !prev.some((p) => p.id === o.id))]);
      setCursor(page.next_cursor);
    } catch {
      toast.error(t("loadError"));
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, query, t]);

  const money = (minor: number, currency: string) => {
    return formatMoney(minor, currency, { locale });
  };

  const filtered = Boolean(q || status || source || tag || codConfirmation || payment || range.from || range.to);
  // What the Filters panel picked, each one a removable chip under the bar.
  const chips: FilterChip[] = [
    ...(status ? [{ key: "status", label: tStatus(status), clear: () => setStatus("") }] : []),
    ...(payment ? [{ key: "payment", label: tl(`payment.${payment}`), clear: () => setPayment("") }] : []),
    ...(datePreset !== "any" ? [{ key: "date", label: tl(`date.${datePreset}`), clear: () => { setDatePreset("any"); setCustomFrom(""); setCustomTo(""); } }] : []),
    ...(source ? [{ key: "source", label: tSource(source), clear: () => setSource("") }] : []),
    ...(codConfirmation ? [{ key: "cod", label: t(`cod.confirmation.${codConfirmation}`), clear: () => setCodConfirmation("") }] : []),
    ...(tag ? [{ key: "tag", label: `#${tag}`, clear: () => setTag("") }] : []),
  ];
  const clearAll = () => chips.forEach((chip) => chip.clear());
  const canRefund = useFeature("commerce.refunds") && canAdmin;
  const canRecord = useFeature("commerce.record_payments") && canAdmin;
  const selectable = useFeature("commerce.shipments") && canAdmin;
  // A connected store ships its own orders, so they take no checkbox.
  const offers = (o: OrderListItem) => rowOffers(o, { canAct, canAdmin, canRefund, canRecord, canShip: selectable });
  const tickable = orders.filter((o) => offers(o).selectable);
  const allSelected = tickable.length > 0 && tickable.every((o) => selected.has(o.id));
  const toggle = (id: string, on: boolean) => setSelected((prev) => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const tooMany = selected.size > BULK_DISPATCH_MAX;
  // The sheet keeps its own copy: the list reloads (and clears the selection) once shipments were requested.
  const startBulk = (action: "create" | "labels") =>
    setBulk({ action, orders: orders.filter((o) => selected.has(o.id)).map((o) => ({ id: o.id, ref: orderRef(o) })) });

  return (
    <div className="space-y-4" data-support-area="commerce.orders.list">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQ(draft.trim());
        }}
      >
        <div className="relative min-w-0 flex-1 basis-36 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => setQ(draft.trim())}
            placeholder={t("searchPlaceholder")} aria-label={t("searchPlaceholder")} className="min-h-11 pl-8 sm:min-h-9" maxLength={100} />
        </div>
        {/* One Filters button: every filter in one panel; what is picked shows as chips under the bar. */}
        <FiltersPanel count={chips.length} onClear={clearAll}>
            <FilterField label={t("filterStatus")}>
              <OptionSelect aria-label={t("filterStatus")} value={status} onValueChange={(v) => setStatus(v as OrderStatus | "")}
                options={[{ value: "", label: t("allStatuses") }, ...ORDER_STATUSES.map((s) => ({ value: s, label: tStatus(s) }))]} />
            </FilterField>
            <FilterField label={tl("filterPayment")}>
              <OptionSelect aria-label={tl("filterPayment")} value={payment} onValueChange={(v) => setPayment(v as PaymentFilter | typeof CASH_DUE | "")}
                options={[{ value: "", label: tl("allPayments") }, ...[...PAYMENT_FILTERS, CASH_DUE].map((p) => ({ value: p, label: tl(`payment.${p}`) }))]} />
            </FilterField>
            <FilterField label={tl("filterDate")}>
              <OptionSelect aria-label={tl("filterDate")} value={datePreset} onValueChange={(v) => setDatePreset(v as DatePreset)}
                options={DATE_PRESETS.map((p) => ({ value: p, label: tl(`date.${p}`) }))} />
              {datePreset === "custom" && (
                <div className="grid grid-cols-2 gap-2">
                  <DatePicker label={tl("dateFrom")} value={customFrom} onChange={(v) => setCustomFrom(v)} max={customTo || undefined} variant="field" className="w-full" />
                  <DatePicker label={tl("dateTo")} value={customTo} onChange={(v) => setCustomTo(v)} min={customFrom || undefined} variant="field" className="w-full" />
                </div>
              )}
            </FilterField>
            <FilterField label={t("filterSource")}>
              <OptionSelect aria-label={t("filterSource")} value={source} onValueChange={(v) => setSource(v as OrderSource | "")}
                options={[{ value: "", label: t("allSources") }, ...ORDER_SOURCES.filter((s) => aiSource || s !== "ai").map((s) => ({ value: s, label: tSource(s) }))]} />
            </FilterField>
            <FilterField label={t("filterCodConfirmation")}>
              <OptionSelect aria-label={t("filterCodConfirmation")} value={codConfirmation} onValueChange={(v) => setCodConfirmation(v as "pending" | "declined" | "")}
                options={[{ value: "", label: t("allCodConfirmations") }, ...(["pending", "declined"] as const).map((c) => ({ value: c, label: t(`cod.confirmation.${c}`) }))]} />
            </FilterField>
            <FilterField label={t("tags.filter")}>
              <Input value={tag} onChange={(e) => setTag(e.target.value.slice(0, 24))} aria-label={t("tags.filter")} className="min-h-11 sm:min-h-9" maxLength={24} />
            </FilterField>
        </FiltersPanel>
      </form>
      <FilterChips chips={chips} onClearAll={clearAll} />
      {payment === CASH_DUE && <p className="text-xs text-muted-foreground">{tl("cashDueHelp")}</p>}

      {selectable && selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-muted px-3 py-2" role="region" aria-label={tl("selected", { count: selected.size })}>
          <span className="text-sm font-medium">{tl("selected", { count: selected.size })}</span>
          {tooMany && <span className="text-xs text-destructive">{tl("tooMany", { max: BULK_DISPATCH_MAX })}</span>}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button variant="outline" className="min-h-11 sm:min-h-8" size="sm" disabled={tooMany} onClick={() => startBulk("create")}>
              <Truck className="h-4 w-4" /> {tl("bulk.create")}
            </Button>
            <Button variant="outline" className="min-h-11 sm:min-h-8" size="sm" disabled={tooMany} onClick={() => startBulk("labels")}>
              <Printer className="h-4 w-4" /> {tl("bulk.labels")}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger disabled={tooMany} render={<Button variant="outline" className="min-h-11 sm:min-h-8" size="sm" />}>
                <FileText className="h-4 w-4" /> {tp("action")}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-44">
                <DropdownMenuItem onClick={() => openPackingSlips([...selected], false)}>{tp("withoutPrices")}</DropdownMenuItem>
                <DropdownMenuItem onClick={() => openPackingSlips([...selected], true)}>{tp("withPrices")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="ghost" className="min-h-11 sm:min-h-8" size="sm" onClick={() => setSelected(new Set())}>{tl("clear")}</Button>
          </div>
        </div>
      )}

      {failed ? (
        <InlineError message={t("loadError")} onRetry={() => setAttempt((n) => n + 1)} />
      ) : loading ? (
        <RowPlaceholders label={t("loading")} />
      ) : orders.length === 0 ? (
        <EmptyState
          icon={ShoppingBag}
          title={filtered ? t("noMatches") : t("emptyTitle")}
          body={filtered ? undefined : t("emptyDesc")}
          action={mayCreate && canAct && !filtered ? <Button className="min-h-11 sm:min-h-9" variant="outline" onClick={onNewOrder}><Plus className="h-4 w-4" /> {ts("newOrder")}</Button> : undefined}
        />
      ) : !wide ? (
        <GroupedList
          header={selectable ? (
            <label className="-ml-1 flex min-h-11 items-center gap-2">
              <Checkbox checked={allSelected} indeterminate={!allSelected && selected.size > 0}
                onCheckedChange={(on) => setSelected(on ? new Set(tickable.map((o) => o.id)) : new Set())} />
              {tl("selectAll")}
            </label>
          ) : undefined}
        >
          {orders.map((order) => {
            const ref = orderRef(order);
            const pay = paymentState(order);
            const ful = fulfilmentState(order.status);
            const offer = offers(order);
            return (
              <GroupedListRow
                key={order.id}
                className="hover:bg-muted/60"
                leading={selectable && !offer.selectable ? <span className="size-11" aria-hidden /> : selectable ? (
                  <label className="relative z-10 flex size-11 items-center justify-center">
                    <Checkbox checked={selected.has(order.id)} aria-label={tl("select", { ref })} onCheckedChange={(on) => toggle(order.id, on)} />
                  </label>
                ) : undefined}
                title={
                  // The whole row opens the order; the checkbox and the menu sit above this button.
                  <button type="button" aria-label={ts("openOrderLabel", { ref })} onClick={() => onOpenOrder(order.id)}
                    className="block w-full truncate text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-primary focus-visible:after:ring-inset">
                    <span className="font-medium">{order.contact?.name || order.contact?.phone || t("unknownCustomer")}</span>
                  </button>
                }
                subtitle={
                  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <span>{ref}</span>
                    {isStoreOrderSource(order.source) && <Badge variant="outline">{tSource(order.source)}</Badge>}
                    <span className="font-medium tabular-nums text-foreground">{money(order.total_minor ?? order.subtotal_minor, order.currency)}</span>
                    {order.finished_at ? <FinishedBadge order={order} /> : <StateBadge tone={FULFILMENT_TONE[ful]}>{ts(`ful.${ful}`)}</StateBadge>}
                    {!closedUnpaid(order) && <StateBadge tone={PAYMENT_TONE[pay]}>{ts(`pay.${pay}`)}</StateBadge>}
                    {order.cod_confirmation && (
                      <StateBadge tone={COD_CONFIRM_TONE[order.cod_confirmation]}>{t(`cod.confirmation.${order.cod_confirmation}`)}</StateBadge>
                    )}
                    <OrderRiskBadge risk={order.risk} />
                    {order.possible_duplicate && <StateBadge tone="warn">{t("duplicate.badge")}</StateBadge>}
                  </span>
                }
                trailing={<span className="relative z-10 -mr-2 flex"><OrderRowMenu order={order} offer={offer} onOpenOrder={onOpenOrder} /></span>}
              />
            );
          })}
        </GroupedList>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table className="[&_td]:px-3.5 [&_td]:py-2.5">
            <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
              <TableRow>
                {selectable && (
                  <TableHead className="w-px">
                    <Checkbox checked={allSelected} indeterminate={!allSelected && selected.size > 0} aria-label={tl("selectAll")}
                      onCheckedChange={(on) => setSelected(on ? new Set(tickable.map((o) => o.id)) : new Set())} />
                  </TableHead>
                )}
                <TableHead>{t("colOrder")}</TableHead>
                <TableHead>{t("colCustomer")}</TableHead>
                <TableHead className="text-right">{t("colItems")}</TableHead>
                <TableHead className="text-right">{t("colTotal")}</TableHead>
                <TableHead>{ts("colPayment")}</TableHead>
                <TableHead>{ts("colFulfilment")}</TableHead>
                <TableHead><span className="sr-only">{ts("actions")}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody data-support-redact="">
              {orders.map((order) => {
                const ref = orderRef(order);
                const pay = paymentState(order);
                const ful = fulfilmentState(order.status);
                const offer = offers(order);
                return (
                  <TableRow key={order.id} tabIndex={0} className="cursor-pointer focus-visible:bg-muted focus-visible:outline-none"
                    data-state={selected.has(order.id) ? "selected" : undefined}
                    aria-label={ts("openOrderLabel", { ref })}
                    onClick={() => onOpenOrder(order.id)}
                    onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) onOpenOrder(order.id); }}>
                    {selectable && (
                      <TableCell className="w-px" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                        {offer.selectable && (
                          <label className="-m-3 flex size-11 items-center justify-center sm:-m-2 sm:size-8">
                            <Checkbox checked={selected.has(order.id)} aria-label={tl("select", { ref })} onCheckedChange={(on) => toggle(order.id, on)} />
                          </label>
                        )}
                      </TableCell>
                    )}
                    <TableCell className="whitespace-nowrap">
                      <span className="font-medium text-foreground">{ref}</span>
                      {isStoreOrderSource(order.source) && <Badge variant="outline" className="ml-2">{tSource(order.source)}</Badge>}
                      <div className="text-xs text-muted-foreground">
                        {format.dateTime(new Date(order.created_at), { dateStyle: "medium" })}{!isStoreOrderSource(order.source) && <> · {tSource(order.source)}</>}
                      </div>
                      {order.tags && order.tags.length > 0 && <div className="mt-0.5 text-xs text-muted-foreground">{order.tags.map((x) => `#${x}`).join(" ")}</div>}
                    </TableCell>
                    <TableCell className="max-w-[14rem] truncate">
                      {order.contact?.name || order.contact?.phone || t("unknownCustomer")}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{order.item_count}</TableCell>
                    <TableCell className="whitespace-nowrap text-right font-medium tabular-nums">
                      {money(order.total_minor ?? order.subtotal_minor, order.currency)}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col items-start gap-1">
                        {!closedUnpaid(order) && <StateBadge tone={PAYMENT_TONE[pay]}>{ts(`pay.${pay}`)}</StateBadge>}
                        {/* One coloured state per column: what else matters is a line under it. */}
                        {order.cod_confirmation && <span className={cn("text-xs", order.cod_confirmation === "declined" ? "text-destructive" : "text-muted-foreground")}>{t(`cod.confirmation.${order.cod_confirmation}`)}</span>}
                        {order.risk && order.risk.level !== "low" && (
                          <span title={order.risk.reasons.map((r) => t(`risk.reasons.${r}`)).join("\n") || undefined}
                            className={cn("text-xs", order.risk.level === "high" ? "text-destructive" : "text-muted-foreground")}>{t(`risk.level.${order.risk.level}`)}</span>
                        )}
                        {order.possible_duplicate && <span className="text-xs text-muted-foreground">{t("duplicate.badge")}</span>}
                      </div>
                    </TableCell>
                    <TableCell>{order.finished_at ? <FinishedBadge order={order} /> : <StateBadge tone={FULFILMENT_TONE[ful]}>{ts(`ful.${ful}`)}</StateBadge>}</TableCell>
                    <TableCell className="w-px text-right" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <OrderRowMenu order={order} offer={offer} onOpenOrder={onOpenOrder} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {!loading && !failed && orders.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {total !== null ? tl("shownOf", { shown: orders.length, total }) : ts("shown", { count: orders.length })}
        </p>
      )}

      {cursor && !loading && !failed && (
        <div className="flex justify-center">
          <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={loadMore} disabled={loadingMore}>
            {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("loadMore")}
          </Button>
        </div>
      )}

      {selectable && (
        <BulkDispatchSheet action={bulk?.action ?? null} orders={bulk?.orders ?? []} onOpenChange={(v) => !v && setBulk(null)}
          onDone={() => setAttempt((n) => n + 1)} />
      )}
    </div>
  );
}

/** The printable packing slips in a new tab (the browser prints them). */
function openPackingSlips(ids: string[], prices: boolean) {
  window.open(`/api/commerce/packing-slips?ids=${ids.join(",")}${prices ? "&prices=1" : ""}`, "_blank", "noopener");
}

/** A row's actions: open, the next step, payment link, record payment, send update, refund and cancel (each opens the order). */
function OrderRowMenu({ order, offer: { step, menu }, onOpenOrder }: {
  order: OrderListItem;
  offer: RowOffers;
  onOpenOrder: (id: string, intent?: OrderIntent | null) => void;
}) {
  const ts = useTranslations("Sales.orders");
  const tp = useTranslations("Commerce.packingSlip");
  const ref = orderRef(order);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={ts("orderActions", { ref })}
        className="inline-flex size-11 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary sm:size-8">
        <MoreHorizontal className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onClick={() => onOpenOrder(order.id)}><Eye className="h-4 w-4" /> {ts("openOrder")}</DropdownMenuItem>
        <DropdownMenuItem onClick={() => openPackingSlips([order.id], false)}><FileText className="h-4 w-4" /> {tp("action")}</DropdownMenuItem>
        {step && <DropdownMenuItem onClick={() => onOpenOrder(order.id, "step")}><Truck className="h-4 w-4" /> {ts(`next.${step}`)}</DropdownMenuItem>}
        {menu.includes("link") && (
          <DropdownMenuItem onClick={() => onOpenOrder(order.id, "link")}><Link2 className="h-4 w-4" /> {ts("sendPaymentLink")}</DropdownMenuItem>
        )}
        {menu.includes("pay") && (
          <DropdownMenuItem onClick={() => onOpenOrder(order.id, "pay")}><Banknote className="h-4 w-4" /> {ts("recordPayment")}</DropdownMenuItem>
        )}
        {menu.includes("update") && (
          <DropdownMenuItem onClick={() => onOpenOrder(order.id, "update")}><Send className="h-4 w-4" /> {ts("sendUpdate")}</DropdownMenuItem>
        )}
        {(menu.includes("refund") || menu.includes("cancel")) && <DropdownMenuSeparator />}
        {menu.includes("refund") && (
          <DropdownMenuItem variant="destructive" onClick={() => onOpenOrder(order.id, "refund")}><Undo2 className="h-4 w-4" /> {ts("refund")}</DropdownMenuItem>
        )}
        {menu.includes("cancel") && (
          <DropdownMenuItem variant="destructive" onClick={() => onOpenOrder(order.id, "cancel")}><X className="h-4 w-4" /> {ts("cancelOrder")}</DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
