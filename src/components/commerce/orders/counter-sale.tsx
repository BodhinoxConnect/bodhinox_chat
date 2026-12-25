"use client";

/**
 * Commerce → Orders → Counter sale (POS-lite). A phone-first screen for the shop counter: a customer (or the
 * walk-in), products found by name or SKU (a scanner that types the SKU and presses Enter adds it), quantities,
 * then cash or UPI. Only ids, quantities and the payment method are sent; the server prices the order from the
 * catalogue and records the payment the way "Record offline payment" does. The total shown while building is the
 * catalogue price; the server's total (price lists, discounts, tax) is shown on the finished sale.
 * An unpaid result (the order exists, the payment did not go through) keeps the same request id, so "Retry
 * payment" repeats the same call and nothing is sold or paid twice.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Banknote, CheckCircle2, Loader2, Smartphone } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ContactField } from "@/components/contacts/contact-field";
import type { PickedContact } from "@/components/ui/contact-picker";
import { formatMoney } from "@/lib/format/money";
import { createCounterSale, documentUrl, getOrderTimeline, type CounterSaleResult } from "./order-api";
import { linesTotal, OrderLines, type OrderLine } from "./order-lines";
import { orderRef } from "@/lib/commerce/order-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { PageHeader } from "@/components/ui/page-header";

type Method = "cash" | "upi";

export function CounterSale() {
  const t = useTranslations("Commerce.counter");
  const locale = useLocale();
  const { profileLoading } = useAuth();
  const canSell = useCan("edit-settings");
  const [requestId, setRequestId] = useState("");
  const [walkIn, setWalkIn] = useState(true);
  const [contact, setContact] = useState<PickedContact | null>(null);
  const [currency, setCurrency] = useState<string | null>(null);
  const [cart, setCart] = useState<OrderLine[]>([]);
  const [method, setMethod] = useState<Method>("cash");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [sale, setSale] = useState<CounterSaleResult | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);

  useEffect(() => {
    setRequestId(crypto.randomUUID());
  }, []);

  // The receipt is issued by a background job just after the payment: look for it a few times.
  useEffect(() => {
    if (!sale?.paid) return;
    let live = true;
    let tries = 0;
    const look = () => {
      void getOrderTimeline(sale.order.id).then((tl) => {
        if (!live) return;
        const receipt = tl?.documents.find((d) => d.kind === "receipt");
        if (receipt) setReceiptId(receipt.id);
        else if (++tries < 6) setTimeout(look, 1500);
      });
    };
    look();
    return () => { live = false; };
  }, [sale]);

  const money = (minor: number, cur = currency) => {
    if (!cur) return String(minor);
    return formatMoney(minor, cur, { locale });
  };
  const estimate = linesTotal(cart);

  const fresh = () => {
    setRequestId(crypto.randomUUID());
    setCart([]); setSale(null); setReceiptId(null); setReference(""); setContact(null); setWalkIn(true);
  };

  async function pay() {
    if (!requestId || busy || cart.length === 0 || (!walkIn && !contact)) return;
    setBusy(true);
    try {
      const r = await createCounterSale({
        contact_id: walkIn ? null : contact!.id, method, reference: reference.trim() || null, client_request_id: requestId,
        lines: cart.map((l) => ({ variant_id: l.variant.id, qty: l.qty })),
      });
      if (!r.ok) {
        toast.error(r.code && t.has(`errors.${r.code}`) ? t(`errors.${r.code}`) : t("errors.generic"));
        // A definite refusal made nothing; a new click may use a fresh id. An uncertain failure keeps its id (a replay is safe).
        if (r.status >= 400 && r.status < 500 && r.status !== 429) setRequestId(crypto.randomUUID());
        return;
      }
      setSale(r.value);
    } catch {
      toast.error(t("errors.generic"));
    } finally {
      setBusy(false);
    }
  }

  // The role is not known yet: an owner must not read that they may not sell.
  if (profileLoading) return null;
  if (!canSell) return <p className="p-4 text-sm text-muted-foreground">{t("adminOnly")}</p>;

  if (sale) {
    const ref = orderRef(sale.order);
    return (
      <div className="mx-auto w-full max-w-lg space-y-4">
        {sale.paid ? (
          <div className="space-y-3 rounded-2xl border border-border bg-card p-6 text-center">
            <CheckCircle2 className="mx-auto h-10 w-10 text-primary" />
            <h1 className="text-lg font-semibold">{t("paidTitle")}</h1>
            <p className="text-sm text-muted-foreground">
              {t("paidBody", { ref, total: money(sale.order.total_minor ?? sale.order.subtotal_minor, sale.order.currency), method: t(`method.${method}`) })}
            </p>
            <div className="flex flex-col gap-2">
              {receiptId && (
                <a className={buttonVariants({ variant: "outline" })} href={documentUrl(receiptId)} target="_blank" rel="noopener noreferrer">{t("openReceipt")}</a>
              )}
              <Link className={buttonVariants({ variant: "outline" })} href={`/commerce/orders/${sale.order.id}`}>{t("openOrder")}</Link>
            </div>
            {!receiptId && <p className="text-xs text-muted-foreground">{t("receiptPending")}</p>}
            <Button className="w-full" onClick={fresh}>{t("newSale")}</Button>
          </div>
        ) : (
          <div className="space-y-3 rounded-2xl border border-border bg-card p-6">
            <h1 className="text-lg font-semibold">{t("unpaidTitle")}</h1>
            <p className="text-sm text-muted-foreground">
              {t("unpaidBody", { ref })} {sale.paymentError && t.has(`paymentErrors.${sale.paymentError}`) ? t(`paymentErrors.${sale.paymentError}`) : t("paymentErrors.generic")}
            </p>
            <Button className="w-full" disabled={busy} onClick={() => void pay()}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t("retryPayment")}
            </Button>
            <Link className={buttonVariants({ variant: "outline", className: "w-full" })} href={`/commerce/orders/${sale.order.id}`}>{t("openOrder")}</Link>
          </div>
        )}
      </div>
    );
  }

  const label = "block px-1 pb-1.5 text-[13px] font-semibold text-foreground";
  return (
    <div data-support-area="commerce.orders.counter" className="space-y-5">
      <PageHeader className="mb-0" title={t("title")} subtitle={t("description")} />

      {/* The till: what is sold on the left, who pays and how on the right. */}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <section>
          <label htmlFor="counter-product-search" className={label}>{t("products")}</label>
          <OrderLines id="counter-product-search" autoFocus lines={cart} onLines={setCart} onCurrency={setCurrency} money={money} />
        </section>

        <div className="space-y-5">
          <section>
            <p className={label}>{t("customer")}</p>
            <SegmentedControl
              aria-label={t("customer")}
              value={walkIn ? "walkIn" : "named"}
              onValueChange={(v) => setWalkIn(v === "walkIn")}
              options={[{ value: "walkIn", label: t("walkIn") }, { value: "named", label: t("namedCustomer") }]}
            />
            {!walkIn && <div className="pt-2"><ContactField value={contact} onChange={setContact} /></div>}
          </section>

          <section>
            <p className={label}>{t("payment")}</p>
            <SegmentedControl
              aria-label={t("payment")}
              value={method}
              onValueChange={setMethod}
              options={[
                { value: "cash", label: <><Banknote className="h-4 w-4" /> {t("method.cash")}</> },
                { value: "upi", label: <><Smartphone className="h-4 w-4" /> {t("method.upi")}</> },
              ]}
            />
            <Input className="mt-2" aria-label={t("reference")} placeholder={method === "upi" ? t("referenceUpi") : t("reference")} maxLength={100}
              value={reference} onChange={(e) => setReference(e.target.value)} />
          </section>

          <div className="flex items-center gap-3 rounded-2xl bg-muted p-3 max-lg:sticky max-lg:bottom-3 max-lg:z-10 max-lg:shadow-md">
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted-foreground">{t("estimate")}</p>
              <p className="text-lg font-semibold tabular-nums" aria-live="polite">{currency ? money(estimate) : "—"}</p>
            </div>
            <Button size="lg" className="pointer-coarse:h-11" disabled={busy || cart.length === 0 || (!walkIn && !contact) || !requestId} onClick={() => void pay()}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t("takePayment")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
