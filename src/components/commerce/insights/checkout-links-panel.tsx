"use client";

/**
 * Shop reports -> Checkout links (backlog 313 c): links made in the period per source, and how many were opened, ordered from and paid.
 * The page mounts it only while CLICK_DETAILS_ENABLED is on. The rules are in src/lib/commerce/checkout-links.ts (types only here).
 */
import { useFormatter, useTranslations } from "next-intl";
import { Block } from "@/components/analytics/kit/block";
import { DataTable, ReportState, useReport } from "@/components/analytics/shared";
import type { CheckoutLinkRow } from "@/lib/commerce/checkout-links";

type Report = { available: false } | { available: true; rows: CheckoutLinkRow[] };

export function CheckoutLinksPanel({ query }: { query: string }) {
  const t = useTranslations("Commerce.insights.checkoutLinks");
  const notKnown = useTranslations("Analytics.spend")("notKnown");
  const format = useFormatter();
  const report = useReport<Report>("shop-checkout-links", query, true, true);
  // Switched off after the page was opened, or no click tracking in the plan.
  if (report.data?.available === false || report.status === 402) return null;
  const rows = report.data?.available ? report.data.rows : null;
  const count = (n: number | null) => (n === null
    ? <><span aria-hidden>–</span><span className="sr-only">{t("notMeasured")}</span></> : format.number(n));
  return (
    <Block title={t("title")} sub={t("description")} loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry}>
      <ReportState loading={false} error={false} onRetry={report.retry} empty={rows?.length === 0}>
        {rows && (
          <div className="space-y-3">
            <DataTable caption={t("title")} columns={[t("source"), t("made"), t("opened"), t("ordered"), t("paid")]}
              rows={rows.map((r) => [r.source ? t(`sources.${r.source}`) : notKnown, count(r.made), count(r.opened), count(r.ordered), count(r.paid)])} />
            <p className="text-xs text-muted-foreground">{t("note")}</p>
          </div>
        )}
      </ReportState>
    </Block>
  );
}
