"use client";

/**
 * Record a payment taken outside the gateway (cash, bank transfer…) for an
 * order, for exactly what is still due (admins with the record-payments
 * permission). Any open payment link for the order is cancelled first. Shown
 * on the order as staff-recorded. Mounted by the order detail page.
 */

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { OptionSelect } from "@/components/ui/option-select";
import { MoneyError } from "@/lib/commerce/money";
import { formatMoney } from "@/lib/format/money";
import { canonicalAmount, moneyInputExample, moneyInputText } from "@/lib/format/money-input";
import { OFFLINE_METHODS, recordOfflinePayment, type OfflineMethod } from "./customer-payments-api";

export function OfflinePaymentDialog({ orderId, currency, dueMinor, open, onOpenChange, onRecorded }: {
  orderId: string;
  currency: string;
  /** What the order still owes (total − already paid). */
  dueMinor: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRecorded?: (paymentId: string) => void;
}) {
  const t = useTranslations("Payments.offline");
  const tm = useTranslations("MoneyInput");
  const locale = useLocale();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<OfflineMethod>("cash");
  const [reference, setReference] = useState("");
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRequestId(crypto.randomUUID());
    setAmount(moneyInputText(Math.max(dueMinor, 0), currency));
    setMethod("cash");
    setReference("");
  }, [open, dueMinor, currency]);

  const submit = async () => {
    let canonical: string;
    try {
      canonical = canonicalAmount(amount, currency);
    } catch (err) {
      if (!(err instanceof MoneyError)) throw err;
      return void toast.error(tm("retype", { example: moneyInputExample(currency) }));
    }
    setBusy(true);
    try {
      const paymentId = await recordOfflinePayment(orderId, { amount: canonical, method, reference: reference.trim() || undefined, client_request_id: requestId }, t("failed"));
      toast.success(t("recorded"));
      onRecorded?.(paymentId);
      onOpenChange(false);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      if (status >= 400 && status < 500 && status !== 429) setRequestId(crypto.randomUUID());
      toast.error(err instanceof Error ? err.message : t("failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description", { amount: formatMoney(Math.max(dueMinor, 0), currency, { locale }) })}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
          <FormRows>
            <FormRow label={t("amount", { currency })} htmlFor="offline-amount">
              <Input id="offline-amount" inputMode="decimal" value={amount} maxLength={20} className="w-40 max-w-full border-transparent bg-card text-right tabular-nums" onChange={(e) => setAmount(e.target.value)} />
            </FormRow>
            <FormRow label={t("method")}>
              <OptionSelect fit aria-label={t("method")} value={method} onValueChange={(v) => setMethod(v as OfflineMethod)}
                options={OFFLINE_METHODS.map((m) => ({ value: m, label: t(`methods.${m}`) }))} />
            </FormRow>
            <FormRow label={t("reference")} htmlFor="offline-reference">
              <Input id="offline-reference" value={reference} maxLength={100} className="w-52 max-w-full border-transparent bg-card" onChange={(e) => setReference(e.target.value)} />
            </FormRow>
          </FormRows>
          <p className="px-1 text-xs text-muted-foreground">{t("help")}</p>
        </div>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button onClick={() => void submit()} disabled={busy || !amount.trim() || !requestId}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("submit")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
