"use client";

/**
 * Commerce -> Shop reports (store plan Phase 8, batch 7): the live view, sales by day / channel / product, shop automations, the GST report
 * with a CSV download, and stock value. Admins only (the API and RLS enforce the same rule). The period and the comparison switch are the
 * analytics ones, shared with /analytics for the visit. Money is in the workspace's minor units, formatted here, one currency at a time;
 * the live view is an aggregate counter with no visitor data.
 */
import { useCallback, useEffect, useState, type ComponentProps } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Download, Loader2, Users } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { FilterBar, RangeCaption } from "@/components/analytics/insights/analytics-header";
import { BarList, CHART_COLORS, XYChart } from "@/components/analytics/insights/charts";
import { AnalyticsFiltersProvider, useAnalyticsFilters } from "@/components/analytics/insights/context";
import { downloadCsv } from "@/components/analytics/insights/csv";
import { useBucketLabels, useDelta, usePercent } from "@/components/analytics/insights/format";
import { Empty, SortableTable } from "@/components/analytics/insights/parts";
import { Block, PageGrid } from "@/components/analytics/kit/block";
import { MetricStrip, type Metric } from "@/components/analytics/kit/metric-strip";
import { ShareBar } from "@/components/analytics/kit/share-bar";
import { DataTable, ReportState, useReport } from "@/components/analytics/shared";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { formatMoney } from "@/lib/format/money";
import { minorToDecimalString } from "@/lib/commerce/money";
import type { LiveView } from "@/lib/commerce/shop-live";
import type { SalesDayRow, SalesReport, StockValueReport, TaxReport } from "@/lib/commerce/shop-reports";
import { LIVE_WINDOW_MINUTES } from "@/lib/commerce/shop-insights-rules";
import { AutomationsPanel } from "./automations-panel";
import { CheckoutLinksPanel } from "./checkout-links-panel";
import { GrowthBlocks } from "./growth-blocks";

const LIVE_POLL_MS = 15_000;
const TOP_PRODUCTS = 8;
/** One colour per sales channel, the same whichever channels sold in the period. */
const CHANNEL_COLORS: Record<string, string> = {
  whatsapp: CHART_COLORS.whatsapp,
  storefront: CHART_COLORS.primary,
  shopify: CHART_COLORS.secondary,
  woocommerce: CHART_COLORS.soft,
  manual: "color-mix(in srgb, var(--primary) 45%, var(--muted))",
  ai: "color-mix(in srgb, var(--muted-foreground) 45%, var(--muted))",
};

interface SalesResponse {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone: string };
  sales: SalesReport;
  previousRange?: { startDay: string; endDay: string };
  previousByDay?: SalesDayRow[];
}

/** Every calendar day from start to end (YYYY-MM-DD), so a day without orders draws as zero. */
function daysBetween(startDay: string, endDay: string): string[] {
  const days: string[] = [];
  for (let at = Date.parse(`${startDay}T00:00:00Z`); at <= Date.parse(`${endDay}T00:00:00Z`); at += 86_400_000) days.push(new Date(at).toISOString().slice(0, 10));
  return days;
}

/** The currency with the most orders; the first of the list when none has any. */
export function mainCurrency(byDay: Pick<SalesDayRow, "currency" | "orders">[], currencies: string[]): string {
  const orders = (code: string) => byDay.reduce((sum, r) => (r.currency === code ? sum + r.orders : sum), 0);
  return currencies.reduce((best, code) => (orders(code) > orders(best) ? code : best), currencies[0] ?? "");
}

/** The page read the switches: `automations` SHOP_AUTOMATION_RESULTS_ENABLED, `checkoutLinks` CLICK_DETAILS_ENABLED. Off, that report is not mounted and asks for nothing. */
export function InsightsPanel({ automations = false, checkoutLinks = false }: { automations?: boolean; checkoutLinks?: boolean }) {
  const t = useTranslations("Commerce.insights");
  const { profileLoading } = useAuth();
  const canView = useCan("edit-settings");
  if (profileLoading) return null; // the role is not known yet
  if (!canView) return <p className="text-sm text-muted-foreground">{t("adminOnly")}</p>;
  return (
    <AnalyticsFiltersProvider>
      <StoreInsights automations={automations} checkoutLinks={checkoutLinks} />
    </AnalyticsFiltersProvider>
  );
}

function StoreInsights({ automations, checkoutLinks }: { automations: boolean; checkoutLinks: boolean }) {
  const t = useTranslations("Commerce.insights");
  const tk = useTranslations("Analytics.kit");
  const { rangeQuery: query, setShown } = useAnalyticsFilters();
  const report = useReport<SalesResponse>("shop-sales", query, true, true);
  const data = report.data?.sales ? report.data : null;
  useEffect(() => {
    if (data?.range) setShown({ range: data.range, previousRange: data.previousRange });
  }, [data, setShown]);
  const currencies = data ? [...new Set([...data.sales.byDay, ...data.sales.byChannel, ...data.sales.byProduct].map((r) => r.currency))].sort() : [];
  const [picked, setPicked] = useState("");
  const currency = currencies.includes(picked) ? picked : mainCurrency(data?.sales.byDay ?? [], currencies);
  return (
    <div className="mx-auto w-full max-w-[1200px] min-w-0 space-y-4" data-support-area="commerce.insights">
      <PageHeader className="mb-0 lg:sr-only" title={t("title")} />
      <FilterBar hide={["channel", "number"]}>
        {currencies.length > 1 && (
          <SegmentedControl className="ms-auto" aria-label={tk("currency")} value={currency} onValueChange={setPicked}
            options={currencies.map((c) => ({ value: c, label: c }))} />
        )}
      </FilterBar>
      <RangeCaption />
      {/* One rhythm between the groups, as inside the grid. */}
      <div className="space-y-7">
        <LivePanel />
        <SalesFigures data={data} currency={currency} loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry} />
        <GrowthBlocks />
        {automations && <AutomationsPanel query={query} />}
        {checkoutLinks && <CheckoutLinksPanel query={query} />}
        <TaxPanel query={query} />
        <StockPanel />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function LivePanel() {
  const t = useTranslations("Commerce.insights.live");
  const [live, setLive] = useState<LiveView | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const res = await authFetch("/api/commerce/insights/live", { cache: "no-store" });
      if (!res.ok) throw new Error("live");
      setLive(((await res.json()) as { live: LiveView }).live);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible") void load(); };
    tick();
    const timer = window.setInterval(tick, LIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);
  const pageName = (p: { page: string; name: string | null }) => {
    const [kind] = p.page.split(":");
    if (kind === "product" || kind === "category") return p.name ?? t(`unknown.${kind}`);
    const key = `pages.${kind === "page" ? p.page.slice(5) : p.page}`;
    return t.has(key as never) ? t(key as never) : p.page;
  };
  const peak = Math.max(1, ...(live?.perMinute ?? [0]));
  return (
    <Block title={t("title")} sub={t("description")}>
      {!live && !failed ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={t("loading")} />
        : failed && !live ? <p role="alert" className="text-sm text-muted-foreground">{t("failed")}</p> : live && (
          <div className="grid gap-4 @container sm:grid-cols-[minmax(0,14rem)_1fr]">
            <div>
              <p className="flex items-center gap-2 text-3xl font-semibold tabular-nums"><Users className="size-6 text-muted-foreground" aria-hidden />{live.active}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t("active")}</p>
              <div className="mt-3 flex h-10 items-end gap-1" role="img" aria-label={t("chart", { minutes: LIVE_WINDOW_MINUTES })}>
                {live.perMinute.map((n, i) => <i key={i} className="block flex-1 rounded-sm bg-primary/70" style={{ height: `${Math.max(6, (n / peak) * 100)}%` }} />)}
              </div>
            </div>
            <div>
              <h3 className="text-xs font-semibold text-muted-foreground">{t("topPages", { minutes: LIVE_WINDOW_MINUTES })}</h3>
              {live.labelled.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">{t("none")}</p> : (
                <ul className="mt-2 grid gap-1 text-sm">
                  {live.labelled.map((p) => (
                    <li key={p.page} className="flex justify-between gap-3"><span className="truncate">{pageName(p)}</span><b className="tabular-nums">{p.hits}</b></li>
                  ))}
                </ul>
              )}
            </div>
            <p className="text-xs text-muted-foreground sm:col-span-2">{t("privacy")}</p>
          </div>
        )}
    </Block>
  );
}

// ---------------------------------------------------------------------------

const sumDays = (rows: SalesDayRow[]) => rows.reduce((sum, r) => ({ net: sum.net + r.netMinor, orders: sum.orders + r.orders }), { net: 0, orders: 0 });

/** The headline figures, the daily line, channels, products and days of one currency. */
function SalesFigures({ data, currency, loading, refreshing, error, onRetry }: {
  data: SalesResponse | null; currency: string; loading: boolean; refreshing?: boolean; error: boolean; onRetry: () => void;
}) {
  const t = useTranslations("Commerce.insights");
  const ts = useTranslations("Commerce.insights.sales");
  const tNone = useTranslations("Analytics.insights.overview.sales");
  const tk = useTranslations("Analytics.kit");
  const tAll = useTranslations("Analytics");
  const tSource = useTranslations("Commerce.orders.sources");
  const locale = useLocale();
  const format = useFormatter();
  const labels = useBucketLabels();
  const delta = useDelta();
  const percent = usePercent();
  const { compare } = useAnalyticsFilters();
  const [allProducts, setAllProducts] = useState(false);
  const n = (v: number) => format.number(v);
  const money = (minor: number) => formatMoney(minor, currency, { locale });
  const channelName = (source: string) => (tSource.has(source as never) ? tSource(source as never) : source);
  const inCurrency = <R extends { currency: string }>(list: R[] | undefined) => list?.filter((r) => r.currency === currency) ?? [];

  const days = inCurrency(data?.sales.byDay);
  const channels = inCurrency(data?.sales.byChannel);
  const products = inCurrency(data?.sales.byProduct);
  const now = sumDays(days);
  const average = now.orders ? Math.round(now.net / now.orders) : null;
  // Product lines do not carry order discounts, so their shares are of the products' own total; unknown when the list is cut.
  const productNet = data?.sales.productsTruncated ? 0 : products.reduce((sum, r) => sum + r.netMinor, 0);
  const best = days.reduce<SalesDayRow | null>((top, r) => (!top || r.netMinor > top.netMinor ? r : top), null);
  // Without a currency of its own this period there is nothing in the same money to compare with.
  const before = compare && currency && data?.previousByDay ? inCurrency(data.previousByDay) : null;
  const was = before && sumDays(before);
  const stats: Metric[] = [
    { key: "net", label: ts("net"), value: currency ? money(now.net) : "–", delta: was ? delta(now.net, was.net) : null },
    { key: "orders", label: t("kpi.orders"), value: data ? n(now.orders) : "–", delta: was ? delta(now.orders, was.orders) : null },
    { key: "average", label: t("kpi.average"), value: average == null ? "–" : money(average), delta: was && was.orders ? delta(average, Math.round(was.net / was.orders)) : null },
    { key: "bestDay", label: t("kpi.bestDay"), value: best ? money(best.netMinor) : "–", note: best ? labels.short(best.day, "day") : undefined },
  ];

  const axisDays = data?.range ? daysBetween(data.range.startDay, data.range.endDay) : [];
  const onDays = new Map(days.map((r) => [r.day, r.netMinor]));
  const values = axisDays.map((day) => onDays.get(day) ?? 0);
  // Day by day against the period before; a shorter one (a month) simply ends.
  const earlierDays = before && data?.previousRange ? daysBetween(data.previousRange.startDay, data.previousRange.endDay) : [];
  const onEarlier = new Map((before ?? []).map((r) => [r.day, r.netMinor]));
  const earlier = earlierDays.length ? axisDays.map((_, i) => (i < earlierDays.length ? onEarlier.get(earlierDays[i]) ?? 0 : null)) : null;

  const state = { loading, refreshing, error, onRetry };
  const nothing = <Empty title={tNone("none")} />;
  // The button also opens units, sales and refunds, so it stays when every product already has its bar.
  const more = products.length > TOP_PRODUCTS
    ? (allProducts ? tk("bars.showFewer") : tk("bars.showAll", { count: products.length }))
    : (allProducts ? tk("hideTable") : tAll("showTable"));
  const exportDays = () => data && downloadCsv(`${ts("fileName")} ${data.range.startDay} ${data.range.endDay}`,
    [ts("day"), ts("orders"), `${ts("net")} (${currency})`], days.map((r) => [r.day, r.orders, minorToDecimalString(r.netMinor, currency)]));

  return (
    <>
      <MetricStrip items={stats} label={ts("title")} {...state} />
      <PageGrid>
        <Block picture title={ts("trendTitle")} sub={ts("description")} height="h-64" {...state}
          table={days.length ? (
            <DataTable caption={ts("trendTitle")} columns={[ts("day"), ts("net"), ...(earlier ? [tk("chart.before")] : [])]}
              rows={axisDays.map((day, i) => [labels.short(day, "day"), money(values[i]), ...(earlier ? [earlier[i] == null ? "–" : money(earlier[i]!)] : [])])} />
          ) : undefined}>
          {days.length ? (
            <XYChart label={ts("trendTitle")} height={240} labels={axisDays.map((day) => labels.short(day, "day"))} long={axisDays.map((day) => labels.long(day, "day"))}
              series={[{ key: "net", name: ts("net"), color: CHART_COLORS.primary, area: true, values }]}
              previous={earlier ? { net: earlier } : undefined}
              format={(v) => (v == null ? "–" : money(v))} axisFormat={(v) => formatMoney(v, currency, { locale, compact: true })} />
          ) : nothing}
        </Block>
        <Block picture span={5} title={ts("channelTitle")} sub={`${ts("channel")} · ${ts("orders")}`} {...state}
          table={channels.length ? (
            <DataTable caption={ts("byChannel")} columns={[ts("channel"), ts("orders"), ts("net")]}
              rows={channels.map((r) => [channelName(r.channel), n(r.orders), money(r.netMinor)])} />
          ) : undefined}>
          <div className="space-y-3">
            <ShareBar label={ts("byChannel")} format={money} parts={channels.map((r) => ({
              key: r.channel, name: `${channelName(r.channel)} · ${n(r.orders)}`, value: r.netMinor, color: CHANNEL_COLORS[r.channel] ?? CHART_COLORS.secondary,
            }))} />
            {!channels.length && <p className="text-sm text-muted-foreground">{tNone("none")}</p>}
          </div>
        </Block>
        <Block span={7} title={ts("productsTitle")} {...state}>
          {!products.length ? nothing : (
            <div className="space-y-3">
              {allProducts ? (
                <DataTable caption={ts("byProduct")} columns={[ts("product"), ts("units"), ts("gross"), ts("refunds"), ts("net")]}
                  rows={products.map((r) => [r.name, n(r.units), money(r.grossMinor), money(r.refundsMinor), money(r.netMinor)])} />
              ) : (
                <BarList label={ts("byProduct")} rows={products.slice(0, TOP_PRODUCTS).map((r) => ({
                  key: r.key, name: r.name, value: r.netMinor, text: money(r.netMinor), share: percent(r.netMinor, productNet),
                }))} />
              )}
              <Button variant="ghost" size="sm" aria-expanded={allProducts} onClick={() => setAllProducts(!allProducts)}>
                {more}
              </Button>
              {data?.sales.productsTruncated && <p className="text-xs text-muted-foreground">{ts("truncated")}</p>}
            </div>
          )}
        </Block>
        <Block flush title={ts("byDay")} {...state}
          tools={days.length > 0 && <Button size="sm" variant="outline" onClick={exportDays}><Download aria-hidden />{ts("exportCsv")}</Button>}>
          {days.length ? (
            <SortableTable caption={ts("byDay")} rows={days} rowKey={(r) => r.day} initial={{ key: "day", dir: -1 }} columns={[
              { key: "day", label: ts("day"), sort: (r) => r.day, cell: (r) => labels.long(r.day, "day") },
              { key: "orders", label: ts("orders"), numeric: true, sort: (r) => r.orders, cell: (r) => n(r.orders) },
              { key: "net", label: ts("net"), numeric: true, sort: (r) => r.netMinor, cell: (r) => money(r.netMinor) },
            ]} />
          ) : nothing}
          <p className="border-t border-separator px-4 py-3 text-xs text-muted-foreground">{ts("note")}</p>
        </Block>
      </PageGrid>
    </>
  );
}

// ---------------------------------------------------------------------------

const heading = "px-4 pt-4 text-[13px] font-semibold text-foreground";

function TaxPanel({ query }: { query: string }) {
  const t = useTranslations("Commerce.insights.tax");
  const locale = useLocale();
  const format = useFormatter();
  const report = useReport<{ tax: TaxReport }>("shop-tax", query, true, true);
  const tax = report.data?.tax ?? null;
  const money = (minor: number, currency: string) => formatMoney(minor, currency, { locale });
  const empty = !!tax && tax.rates.length === 0 && tax.months.length === 0;
  const rate = (bps: number | null) => (bps === null ? t("noRate") : `${format.number(bps / 100)}%`);
  type Rate = TaxReport["rates"][number];
  type Month = TaxReport["months"][number];
  const amount = <R extends { currency: string }>(key: string, label: string, value: (r: R) => number) =>
    ({ key, label, numeric: true, sort: value, cell: (r: R) => money(value(r), r.currency) });
  return (
    <Block flush title={t("title")} sub={t("description")} loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry}
      tools={<a href={`/api/analytics/shop-tax/export?${query}`} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-input px-3 text-xs font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11"><Download className="size-3.5" aria-hidden />{t("download")}</a>}>
      <ReportState loading={false} error={false} onRetry={report.retry} empty={empty}>
        {tax && (
          <div className="space-y-2">
            <h3 className={heading}>{t("byRate")}</h3>
            <SortableTable caption={t("byRate")} rows={tax.rates} rowKey={(r) => `${r.month}:${r.currency}:${r.rateBps}`} initial={{ key: "month", dir: 1 }} columns={[
              { key: "month", label: t("month"), sort: (r: Rate) => r.month, cell: (r: Rate) => r.month },
              { key: "rate", label: t("rate"), numeric: true, sort: (r: Rate) => r.rateBps ?? -1, cell: (r: Rate) => rate(r.rateBps) },
              amount<Rate>("taxable", t("taxable"), (r) => r.taxableMinor),
              amount<Rate>("tax", t("tax"), (r) => r.taxMinor),
              amount<Rate>("cgst", t("cgst"), (r) => r.cgstMinor),
              amount<Rate>("sgst", t("sgst"), (r) => r.sgstMinor),
              amount<Rate>("igst", t("igst"), (r) => r.igstMinor),
            ]} />
            <h3 className={heading}>{t("totals")}</h3>
            <SortableTable caption={t("totals")} rows={tax.months} rowKey={(m) => `${m.month}:${m.currency}`} initial={{ key: "month", dir: 1 }} columns={[
              { key: "month", label: t("month"), sort: (m: Month) => m.month, cell: (m: Month) => m.month },
              { key: "receipts", label: t("receipts"), numeric: true, sort: (m: Month) => m.receipts, cell: (m: Month) => format.number(m.receipts) },
              amount<Month>("tax", t("tax"), (m) => m.taxMinor),
              amount<Month>("cgst", t("cgst"), (m) => m.cgstMinor),
              amount<Month>("sgst", t("sgst"), (m) => m.sgstMinor),
              amount<Month>("igst", t("igst"), (m) => m.igstMinor),
              { key: "creditNotes", label: t("creditNotes"), numeric: true, sort: (m: Month) => m.creditNotes, cell: (m: Month) => format.number(m.creditNotes) },
              amount<Month>("creditTax", t("creditTax"), (m) => -m.creditTaxMinor),
            ]} />
            <p className="border-t border-separator px-4 py-3 text-xs text-muted-foreground">{t("note")}</p>
          </div>
        )}
      </ReportState>
    </Block>
  );
}

/** A long table that starts with its first ten rows. */
export function FoldedTable<R>(props: ComponentProps<typeof SortableTable<R>>) {
  const t = useTranslations("Analytics.kit.bars");
  const [all, setAll] = useState(false);
  return (
    <>
      <SortableTable {...props} limit={all ? undefined : 10} />
      {props.rows.length > 10 && (
        <div className="flex justify-center border-t border-separator p-2">
          <Button size="sm" variant="ghost" onClick={() => setAll(!all)} aria-expanded={all}>
            {all ? t("showFewer") : t("showAll", { count: props.rows.length })}
          </Button>
        </div>
      )}
    </>
  );
}

function StockPanel() {
  const t = useTranslations("Commerce.insights.stock");
  const locale = useLocale();
  const format = useFormatter();
  // Stock is as of now: the range does not apply.
  const report = useReport<{ stock: StockValueReport }>("shop-stock", "", true, true);
  const stock = report.data?.stock ?? null;
  const empty = !!stock && stock.costed.length === 0 && stock.noCost.length === 0;
  const money = (minor: number, currency: string) => formatMoney(minor, currency, { locale });
  type Costed = StockValueReport["costed"][number];
  type Uncosted = StockValueReport["noCost"][number];
  return (
    <Block flush title={t("title")} sub={t("description")} loading={report.loading} error={report.error} onRetry={report.retry}>
      <ReportState loading={false} error={false} onRetry={report.retry} empty={empty}>
        {stock && (
          <div className="space-y-2">
            <p className="px-4 pt-4 text-xs text-muted-foreground">{t("liveNote")}</p>
            {stock.totals.length > 0 && (
              <dl className="flex flex-wrap gap-x-8 gap-y-2 px-4">
                {stock.totals.map((total) => (
                  <div key={total.currency}><dt className="text-xs text-muted-foreground">{t("total", { units: format.number(total.units) })}</dt>
                    <dd className="text-xl font-semibold tabular-nums">{money(total.valueMinor, total.currency)}</dd></div>
                ))}
              </dl>
            )}
            {stock.costed.length > 0 && (
              <>
                <h3 className={heading}>{t("costed")}</h3>
                <FoldedTable caption={t("costed")} rows={stock.costed} rowKey={(r) => r.variantId} initial={{ key: "value", dir: -1 }} columns={[
                  { key: "product", label: t("product"), sort: (r: Costed) => r.name.toLowerCase(), cell: (r: Costed) => `${r.name} (${r.sku})` },
                  { key: "onHand", label: t("onHand"), numeric: true, sort: (r: Costed) => r.onHand, cell: (r: Costed) => format.number(r.onHand) },
                  { key: "unitCost", label: t("unitCost"), numeric: true, sort: (r: Costed) => r.unitCostMinor, cell: (r: Costed) => money(r.unitCostMinor, r.currency) },
                  { key: "value", label: t("value"), numeric: true, sort: (r: Costed) => r.valueMinor, cell: (r: Costed) => money(r.valueMinor, r.currency) },
                ]} />
              </>
            )}
            {stock.noCost.length > 0 && (
              <>
                <h3 className={heading}>{t("noCost")}</h3>
                <p className="px-4 text-xs text-muted-foreground">{t("noCostHint")}</p>
                <FoldedTable caption={t("noCost")} rows={stock.noCost} rowKey={(r) => r.variantId} initial={{ key: "onHand", dir: -1 }} columns={[
                  { key: "product", label: t("product"), sort: (r: Uncosted) => r.name.toLowerCase(), cell: (r: Uncosted) => `${r.name} (${r.sku})` },
                  { key: "onHand", label: t("onHand"), numeric: true, sort: (r: Uncosted) => r.onHand, cell: (r: Uncosted) => format.number(r.onHand) },
                ]} />
              </>
            )}
            <div className="space-y-1 border-t border-separator px-4 py-3 text-xs text-muted-foreground">
              {stock.truncated && <p>{t("truncated")}</p>}
              <p>{t("basis")}</p>
            </div>
          </div>
        )}
      </ReportState>
    </Block>
  );
}
