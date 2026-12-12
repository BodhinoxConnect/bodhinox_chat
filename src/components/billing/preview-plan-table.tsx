"use client";

// P4 UI preview (System B): the V1 plan prices with a Monthly/Yearly switch, shown on /pricing
// (only when no online plan is active) and under Settings › Plan & billing. No checkout here.
// System A must wire: create these plans and prices in the billing tables (monthly and yearly,
// GST added at checkout), then /pricing and the plan picker show the real ones and this table goes.

import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";

import { PillChoice, PreviewPill } from "@/components/preview/preview-kit";
import { cn } from "@/lib/utils";

type Interval = "month" | "year";
type PlanId = "free" | "starter" | "growth" | "scale";

// P4 UI preview: V1 prices in rupees a month, before GST (yearly is billed once a year).
const PLANS: { id: PlanId; month: number; year: number; popular?: boolean }[] = [
  { id: "free", month: 0, year: 0 },
  { id: "starter", month: 1499, year: 1199 },
  { id: "growth", month: 3499, year: 2799, popular: true },
  { id: "scale", month: 8999, year: 7199 },
];

export function PreviewPlanTable({ className }: { className?: string }) {
  const t = useTranslations("P4Preview.integrations");
  const format = useFormatter();
  const [interval, setPeriod] = useState<Interval>("month");
  const rupees = (n: number) => format.number(n, { style: "currency", currency: "INR", maximumFractionDigits: 0 });

  return (
    <section className={cn("space-y-4", className)} aria-labelledby="preview-plans-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="preview-plans-title" className="text-lg font-semibold text-foreground">{t("plans.title")}</h2>
            <PreviewPill />
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">{t("plans.hint")}</p>
        </div>
        <PillChoice<Interval> label={t("plans.interval")} value={interval} onChange={setPeriod}
          options={[{ value: "month", label: t("plans.monthly") }, { value: "year", label: t("plans.yearly") }]} />
      </div>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {PLANS.map((plan) => {
          const price = interval === "year" ? plan.year : plan.month;
          return (
            <li key={plan.id} data-testid={`preview-plan-${plan.id}`}
              className={cn("flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4", plan.popular && "border-primary/50 ring-1 ring-primary/30")}>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t(`plans.${plan.id}.name`)}</h3>
                {plan.popular && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary">{t("plans.popular")}</span>}
              </div>
              <div>
                <p className="text-2xl font-semibold tracking-tight text-foreground">
                  {rupees(price)}
                  <span className="text-sm font-normal text-muted-foreground"> {t("plans.perMonth")}</span>
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {plan.month === 0 ? t("plans.noFee")
                    : interval === "year" ? t("plans.billedYearly", { total: rupees(plan.year * 12) })
                    : t("plans.plusGst")}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground">{t("plans.gstNote")}</p>
    </section>
  );
}
