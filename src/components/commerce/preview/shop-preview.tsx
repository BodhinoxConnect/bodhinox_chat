"use client";

// P4 UI preview (System B): shop gap features. Local state only, nothing is saved.
// System A adds the settings to the store settings row and the worker jobs:
// - PaymentReminderRow: a reminder when a payment link is still unpaid (in Send payment link).
// - CodToOnlineCard: ask cash-on-delivery buyers to pay online for a small discount (Checkout).
// - CartRecoverySeriesCard: a series of abandoned-cart reminders, WooCommerce too (Marketing).

import { useState } from "react";
import { useTranslations } from "next-intl";
import { BellRing, CreditCard, ShoppingCart } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { PillChoice, PreviewCard, PreviewPill, ToggleRow } from "@/components/preview/preview-kit";

export function PaymentReminderRow() {
  const t = useTranslations("P4Preview.shop");
  const [on, setOn] = useState(true);
  const [after, setAfter] = useState<"6h" | "1d" | "3d">("1d");
  return (
    <div className="space-y-2 rounded-xl bg-muted/60 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <BellRing className="size-4 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0 flex-1 text-[13px] font-medium">{t("reminder")}</span>
        <PreviewPill />
        <Switch checked={on} onCheckedChange={setOn} aria-label={t("reminder")} />
      </div>
      {on && (
        <PillChoice label={t("reminderAfter")} value={after} onChange={setAfter}
          options={[{ value: "6h", label: t("after6h") }, { value: "1d", label: t("after1d") }, { value: "3d", label: t("after3d") }]} />
      )}
    </div>
  );
}

export function CodToOnlineCard() {
  const t = useTranslations("P4Preview.shop");
  const [on, setOn] = useState(false);
  const [discount, setDiscount] = useState("5");
  return (
    <PreviewCard icon={CreditCard} title={t("codTitle")} hint={t("codHint")}>
      <ToggleRow title={t("codToggle")} checked={on} onChange={setOn}>
        <span className="text-xs text-muted-foreground">{t("codDiscount")}</span>
        <Input value={discount} onChange={(e) => setDiscount(e.target.value.replace(/\D/g, "").slice(0, 2))} inputMode="numeric"
          aria-label={t("codDiscount")} className="h-9 w-16 rounded-xl bg-muted text-center" />
        <span className="text-xs text-muted-foreground">%</span>
      </ToggleRow>
      {on && (
        // P4 UI preview: the message buyers get, with a sample order.
        <div className="rounded-xl bg-muted/60 p-3 text-[13px] leading-5">
          {t("codMessage", { discount: discount || "0", order: "#1042" })}
        </div>
      )}
    </PreviewCard>
  );
}

// P4 UI preview: sample series. System A stores the steps and runs them from the cart worker.
const STEPS = [
  { id: "1h", discount: false },
  { id: "24h", discount: false },
  { id: "72h", discount: true },
] as const;

export function CartRecoverySeriesCard() {
  const t = useTranslations("P4Preview.shop");
  const [on, setOn] = useState<Record<string, boolean>>({ "1h": true, "24h": true, "72h": false });
  const [woo, setWoo] = useState(false);
  return (
    <PreviewCard icon={ShoppingCart} title={t("cartTitle")} hint={t("cartHint")}>
      <ol className="space-y-2">
        {STEPS.map((step, i) => (
          <li key={step.id} className="flex items-center gap-3 rounded-xl bg-muted/60 px-3 py-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-card text-xs font-semibold">{i + 1}</span>
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium">{t(`cartStep.${step.id}`)}</p>
              <p className="text-xs text-muted-foreground">{step.discount ? t("cartWithDiscount") : t("cartPlain")}</p>
            </div>
            <Switch checked={on[step.id]} onCheckedChange={(v) => setOn({ ...on, [step.id]: v })} aria-label={t(`cartStep.${step.id}`)} />
          </li>
        ))}
      </ol>
      <ToggleRow title={t("cartWoo")} hint={t("cartWooHint")} checked={woo} onChange={setWoo} />
    </PreviewCard>
  );
}
