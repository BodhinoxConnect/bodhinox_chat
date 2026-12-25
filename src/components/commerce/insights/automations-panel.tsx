"use client";

/**
 * Shop reports -> Automations (v1.4-k): one row per shop automation with what it sent, the orders that followed and the estimated
 * message cost. The page mounts it only while the switch is on. The
 * counting rules are in src/lib/commerce/automation-results.ts (types only are imported here).
 */
import type { ReactNode } from "react";
import Link from "next/link";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Download } from "lucide-react";
import { Block } from "@/components/analytics/kit/block";
import { DataTable, ReportState, useReport } from "@/components/analytics/shared";
import { formatMajor, formatMoney } from "@/lib/format/money";
import type { AutomationResults } from "@/lib/commerce/automation-results";

type Report = { available: false } | { available: true; results: AutomationResults };
const RULES = ["lastTouch", "window", "stores", "cod", "updates", "refunds", "recent", "cost", "campaigns"] as const;

export function AutomationsPanel({ query }: { query: string }) {
  const t = useTranslations("Commerce.insights.automations");
  const report = useReport<Report>("shop-automations", query, true, true);
  // Switched off after the page was opened.
  if (report.data?.available === false) return null;
  const results = report.data?.available ? report.data.results : null;
  return (
    <Block title={t("title")} sub={t("description")} loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry}
      tools={<a href={`/api/analytics/shop-automations/export?${query}`} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-input px-3 text-xs font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11"><Download className="size-3.5" aria-hidden />{t("download")}</a>}>
      <ReportState loading={false} error={false} onRetry={report.retry} empty={!!results && results.rows.length === 0}>
        {results && <AutomationsReport results={results} />}
      </ReportState>
    </Block>
  );
}

export function AutomationsReport({ results: { rows, totals } }: { results: AutomationResults }) {
  const t = useTranslations("Commerce.insights.automations");
  const tSource = useTranslations("Commerce.orders.sources");
  const locale = useLocale();
  const format = useFormatter();
  const name = (key: string) => {
    const parts = key.split(":");
    const [kind, step, store] = parts[0] === "store" ? [parts[2], parts[3], parts[1]] : [parts[0], parts[1], ""];
    if (!t.has(`names.${kind}` as never)) return key;
    return t(`names.${kind}` as never, { step: step ?? "", store: tSource.has(store as never) ? tSource(store as never) : store } as never);
  };
  const unknown = <><span aria-hidden>–</span><span className="sr-only">{t("notMeasured")}</span></>;
  const lines = (values: string[] | null): ReactNode => (!values ? unknown : values.length === 0 ? format.number(0)
    : values.map((value) => <span key={value} className="block">{value}</span>));
  const revenue = (list: AutomationResults["totals"]["revenue"] | null) => lines(list && list.map((r) => formatMoney(r.minor, r.currency, { locale })));
  const cost = (list: AutomationResults["totals"]["spend"]) => lines(list && list.map((s) => formatMajor(s.total, s.currency, { locale })));
  return (
    <div className="space-y-3">
      <DataTable caption={t("title")} columns={[t("automation"), t("sent"), t("failed"), t("orders"), t("revenue"), t("cost"), t("rate")]}
        rows={[
          ...rows.map((r) => [name(r.key), format.number(r.sent), format.number(r.failed), r.orders === null ? unknown : format.number(r.orders), revenue(r.revenue), cost(r.spend),
            r.recoveryRate === null ? unknown : format.number(r.recoveryRate, { style: "percent", maximumFractionDigits: 1 })]),
          [<b key="total">{t("total")}</b>, format.number(totals.sent), format.number(totals.failed), format.number(totals.orders), revenue(totals.revenue), cost(totals.spend), ""],
        ]} />
      {totals.unclear > 0 && (
        <p className="text-xs text-muted-foreground">{t("unclear", { count: totals.unclear })}{" "}
          <Link href="/settings?tab=needs-review" className="font-medium text-primary hover:underline">{t("unclearLink")}</Link></p>
      )}
      {totals.unpriced > 0 && <p className="text-xs text-muted-foreground">{t("costKnown", { known: format.number(totals.sent - totals.unpriced), sent: format.number(totals.sent) })}</p>}
      <details className="text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer rounded-md font-medium transition-colors duration-150 hover:text-foreground">{t("rulesTitle")}</summary>
        <ul className="mt-2 list-disc space-y-1 ps-4">{RULES.map((rule) => <li key={rule}>{t(`rules.${rule}`)}</li>)}</ul>
      </details>
    </div>
  );
}
