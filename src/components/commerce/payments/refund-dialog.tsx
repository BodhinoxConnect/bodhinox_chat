"use client";

/**
 * Refund part or all of a gateway payment (admins with the refunds
 * permission). One request id per dialog opening: a retried click returns the
 * same refund. Razorpay is asked once, in the background; the refund shows as
 * pending until Razorpay reports it processed.
 */

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { OptionSelect } from "@/components/ui/option-select";
import { Textarea } from "@/components/ui/textarea";
import { MoneyError } from "@/lib/commerce/money";
import { formatMoney } from "@/lib/format/money";
import { canonicalAmount, moneyInputExample, moneyInputText, parseMoneyInput } from "@/lib/format/money-input";
import { REFUND_REASONS, requestRefund, type CustomerPaymentItem, type RefundReason } from "./customer-payments-api";

export function RefundDialog({ payment, open, onOpenChange, onRequested, defaultRestock = false }: {
  payment: CustomerPaymentItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRequested?: (refundId: string) => void;
  /**
   * Pre-ticks "put the items back in stock" (an undispatched order), but only
   * while the amount is the full refundable balance: the server restocks
   * nothing for a partial refund of an order that still ships.
   */
  defaultRestock?: boolean;
}) {
  const t = useTranslations("Payments.refunds");
  const tm = useTranslations("MoneyInput");
  const locale = useLocale();
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState<RefundReason>("customer_request");
  const [note, setNote] = useState("");
  const [restockChoice, setRestockChoice] = useState<boolean | null>(null);
  const [toStoreCredit, setToStoreCredit] = useState(false);
  const [requestId, setRequestId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !payment) return;
    setRequestId(crypto.randomUUID());
    setAmount(moneyInputText(payment.refundable_minor, payment.currency));
    setReason("customer_request");
    setNote("");
    setRestockChoice(null);
    setToStoreCredit(false);
  }, [open, payment]);

  if (!payment) return null;

  const isFull = (() => {
    try { return parseMoneyInput(amount, payment.currency) === payment.refundable_minor; } catch { return false; }
  })();
  // Until staff tick or untick it, the box follows the amount.
  const restock = restockChoice ?? (defaultRestock && isFull);

  const submit = async () => {
    let canonical: string;
    try {
      canonical = canonicalAmount(amount, payment.currency);
    } catch (err) {
      if (!(err instanceof MoneyError)) throw err;
      return void toast.error(tm("retype", { example: moneyInputExample(payment.currency) }));
    }
    setBusy(true);
    try {
      const refundId = await requestRefund(payment.id, {
        amount: canonical, reason, note: note.trim() || undefined, restock, client_request_id: requestId,
        ...(toStoreCredit ? { to_store_credit: true } : {}),
      }, t("failed"));
      toast.success(t(toStoreCredit ? "creditedToStore" : "requested"));
      onRequested?.(refundId);
      onOpenChange(false);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      // A definite refusal created nothing; anything else keeps the id so a retry cannot refund twice.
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
          <SheetDescription>{t("description", { amount: formatMoney(payment.refundable_minor, payment.currency, { locale }) })}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
          <FormRows>
            <FormRow label={t("amount", { currency: payment.currency })} htmlFor="refund-amount">
              <Input id="refund-amount" inputMode="decimal" value={amount} maxLength={20} className="w-40 max-w-full border-transparent bg-card text-right tabular-nums" onChange={(e) => setAmount(e.target.value)} />
            </FormRow>
            <FormRow label={t("reason")}>
              <OptionSelect fit aria-label={t("reason")} value={reason} onValueChange={(v) => setReason(v as RefundReason)}
                options={REFUND_REASONS.map((r) => ({ value: r, label: t(`reasons.${r}`) }))} />
            </FormRow>
            {payment.order_id && (
              <FormRow label={t("toStoreCredit")} help={t("toStoreCreditHelp")}>
                <Switch aria-label={t("toStoreCredit")} checked={toStoreCredit} onCheckedChange={setToStoreCredit} />
              </FormRow>
            )}
            {payment.order_id && (
              <FormRow label={t("restock")} help={t("restockHelp")}>
                <Switch aria-label={t("restock")} checked={restock} onCheckedChange={setRestockChoice} />
              </FormRow>
            )}
          </FormRows>
          <div>
            <label htmlFor="refund-note" className="block px-1 pb-1.5 text-[13px] font-semibold text-foreground">{t("note")}</label>
            <Textarea id="refund-note" value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button variant="destructive" onClick={() => void submit()} disabled={busy || !amount.trim() || !requestId}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("submit")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
