"use client";

/**
 * One order screen, shown as a full page (/commerce/orders/[id]) or as a sheet over the orders list.
 * Top to bottom: the reference with its status, ONE next-step button (from lib/commerce/order-state)
 * and the other actions in a "more" menu; then Payment (totals, payments and refunds), Shipment and
 * Customer; then closed sections for items and edits, returns, tax invoice, tags, history and notes.
 * Actions that take input (ship, send update, cancel and refund) open a sheet that stays open and
 * says what went wrong when the server refuses; a plain cancel confirms in red and reports a failure
 * in a toast. An order of a connected store is read-only: a notice and a link to the store replace every action but
 * the tags and the internal note. Money actions show the amount and the order. The server re-checks every rule; this only offers what the state allows.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  ChevronLeft, Banknote, Check, ExternalLink, Link2, Loader2, MessageSquare, MoreHorizontal, PackageCheck, Send, Truck, Undo2, User, X,
} from "lucide-react";

import { useAreaAccess } from "@/hooks/use-area";
import { useCan } from "@/hooks/use-can";
import { useFeature } from "@/hooks/use-feature";
import { AreaLink } from "@/components/auth/area-link";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useConfirm } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { OfflinePaymentDialog } from "@/components/commerce/payments/offline-payment-dialog";
import { OrderPaymentsPanel } from "@/components/commerce/payments/customer-payments-table";
import { paymentLinkAction } from "@/components/commerce/payments/payment-api";
import { formatMoney } from "@/lib/format/money";
import { ORDER_LIMITS, type OrderStatus } from "@/lib/commerce/order-format";
import {
  allowedActions, amountDue, amountRefundable, canStartReturn, closedUnpaid, COD_CONFIRM_TONE, isUnpaidCodOrder, fulfilmentState, nextStep, nextStepAction,
  orderRef, PAYMENT_TONE, paymentState, selectableStatuses, STATE_LABELS, STATUS_TONE, updateTextKey, type OrderAction,
} from "@/lib/commerce/order-state";
import { formatShipDate } from "@/lib/commerce/selling-rules";
import { cn } from "@/lib/utils";
import {
  cancelAndRefundOrder, cancelOrderInShopify, deliverOrder, discountRows, dispatchOrder, getOrder, getOrderTimeline, listOrderReturns, tenderRows, updateOrder,
  type ApiResult, type OrderDetail, type OrderReturn, type OrderTimeline,
} from "./order-api";
import { sendOrderPaymentLink, sendOrderUpdate } from "./order-actions";
import { OrderEditPanel } from "./order-edit-panel";
import { OrderFulfilmentPanel } from "./order-fulfilment-panel";
import { OrderReturnsPanel } from "./order-returns-panel";
import { OrderRiskBadge } from "./order-risk-badge";
import { OrderTags } from "./order-tags";
import { OrderTaxInvoicePanel } from "./order-tax-invoice-panel";
import { FinishedBadge } from "./finished-badge";
import { OrderTimelinePanel } from "./order-timeline";
import { StateBadge } from "./state-badge";

/** An action picked from the list's row menu, started once the order has loaded. */
export type OrderIntent = "step" | "update" | "link" | "pay" | "cancel" | "refund";

const TRACKING_MAX = 200;

/** A delivery address as people write it: the name only when it is not the customer's, the town on one line, the country's name. */
function addressLines(address: Record<string, unknown>, customer: string | null | undefined, locale: string): string[] {
  const part = (key: string) => (typeof address[key] === "string" ? (address[key] as string).trim() : "");
  const code = part("country");
  let country = code;
  try { if (/^[A-Z]{2}$/.test(code)) country = new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code; } catch { /* an unknown code stays as it is */ }
  return [
    part("name") === (customer ?? "").trim() ? "" : part("name"), part("line1"), part("line2"),
    [[part("city"), part("state")].filter(Boolean).join(", "), part("postal_code")].filter(Boolean).join(" "), country,
  ].filter(Boolean);
}
const STEP_ICON: Partial<Record<OrderAction, ReactNode>> = {
  confirm: <Check className="h-4 w-4" />,
  send_payment_link: <Link2 className="h-4 w-4" />,
  record_payment: <Banknote className="h-4 w-4" />,
  ship: <Truck className="h-4 w-4" />,
  deliver: <PackageCheck className="h-4 w-4" />,
};

type SheetKind = "ship" | "update" | "refund" | null;

/** What the page says about a pay-now offer that is not settled. "Sent" only when the offer itself says so. */
export function prepaidOfferText(offer: { status: string; link_status: string | null }): string {
  if (offer.link_status === "paid") return "prepaid.paidWaiting";
  if (offer.link_status === "partially_paid") return "prepaid.partlyPaid";
  if (offer.status === "sent") return "prepaid.open";
  if (offer.status === "outcome_unknown") return "prepaid.unclear";
  return offer.status === "failed" || offer.status === "skipped" ? "prepaid.notSent" : "prepaid.waiting";
}

export function OrderView({ orderId, onChanged, variant = "page", intent = null }: {
  orderId: string;
  /** Called after the order changed (the list refreshes its row). */
  onChanged?: () => void;
  variant?: "page" | "sheet";
  intent?: OrderIntent | null;
}) {
  const t = useTranslations("Commerce.orders.view");
  const tOrders = useTranslations("Commerce.orders");
  const tSales = useTranslations("Sales.orders");
  const tLife = useTranslations("Commerce.orders.lifecycle");
  const tStatus = useTranslations(STATE_LABELS.status);
  const tPay = useTranslations(STATE_LABELS.payment);
  const tTimeline = useTranslations("Commerce.orders.timeline");
  const tSource = useTranslations("Commerce.orders.sources");
  const format = useFormatter();
  const locale = useLocale();
  const router = useRouter();
  const confirm = useConfirm();
  const canAct = useCan("send-messages");
  const canAdmin = useCan("edit-settings");
  const { isOpen } = useAreaAccess();
  const canRefund = useFeature("commerce.refunds") && canAdmin;
  const canRecord = useFeature("commerce.record_payments") && canAdmin;
  const canCheckout = useFeature("commerce.checkout") && canAct;

  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [timeline, setTimeline] = useState<OrderTimeline | null>(null);
  const [returns, setReturns] = useState<OrderReturn[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<SheetKind>(null);
  // What went wrong in the open action sheet (it stays open on failure).
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [tracking, setTracking] = useState("");
  const [updateText, setUpdateText] = useState("");
  const [refundNote, setRefundNote] = useState("");
  // Set after a 409 offline_payment: part of the money must be returned outside Razorpay first.
  const [outsideNeeded, setOutsideNeeded] = useState(false);
  const [outsideConfirmed, setOutsideConfirmed] = useState(false);
  const [note, setNote] = useState("");
  const handledIntent = useRef<string | null>(null);
  const paymentRef = useRef<HTMLElement | null>(null);

  const load = useCallback(async () => {
    const [r, tl, rs] = await Promise.all([
      getOrder(orderId), getOrderTimeline(orderId).catch(() => null), listOrderReturns(orderId).catch(() => [] as OrderReturn[]),
    ]);
    if (r.ok) {
      setOrder(r.value);
      setNote(r.value.note ?? "");
      setState("ready");
    } else setState(r.status === 404 ? "missing" : "error");
    setTimeline(tl);
    setReturns(rs);
  }, [orderId]);

  useEffect(() => {
    // Mounted per order (callers key it by id), so the first load starts from the loading state.
    let cancelled = false;
    Promise.all([
      getOrder(orderId), getOrderTimeline(orderId).catch(() => null), listOrderReturns(orderId).catch(() => [] as OrderReturn[]),
    ])
      .then(([r, tl, rs]) => {
        if (cancelled) return;
        if (r.ok) {
          setOrder(r.value);
          setNote(r.value.note ?? "");
          setState("ready");
        } else setState(r.status === 404 ? "missing" : "error");
        setTimeline(tl);
        setReturns(rs);
      })
      .catch(() => !cancelled && setState("error"));
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  const reload = useCallback(async () => {
    try {
      await load();
    } catch {
      toast.error(tOrders("loadError"));
    }
    onChanged?.();
  }, [load, onChanged, tOrders]);

  const money = (minor: number, currency: string) => {
    return formatMoney(minor, currency, { locale });
  };

  const errorText = (r: ApiResult<unknown>) => (r.ok ? "" : r.code === "conflict" ? tLife("conflict") : r.status === 403 ? tLife("forbidden")
    : r.code === "shipment_live" ? tLife("shipmentLive") : r.code === "order_refunded" ? tLife("refundedInFull")
      : r.code === "prepaid_offer_open" ? tLife("prepaidOfferOpen")
      : r.code === "prepaid_offer_paid" ? tLife("prepaidOfferPaid")
      : r.code === "bad_transition" ? tLife("notAllowed")
        : r.code === "external_readonly" && order ? tOrders("store.readOnly", { source: tSource(order.source) }) : tSales("stepFailed"));

  /** Runs one action. From an action sheet (`inSheet`), a failure shows in the sheet instead of a toast. */
  async function run<T>(key: string, call: () => Promise<ApiResult<T>>, success: string | ((value: T) => string), inSheet = false): Promise<ApiResult<T> | null> {
    setBusy(key);
    if (inSheet) setSheetError(null);
    try {
      const r = await call();
      if (r.ok) toast.success(typeof success === "function" ? success(r.value) : success);
      else if (r.code === "offline_payment") {
        setOutsideNeeded(true);
        // The refund sheet explains this beside its checkbox.
        if (!inSheet) toast.error(tLife("cancelRefundOutsideNeeded"));
      } else if (inSheet) setSheetError(errorText(r));
      else toast.error(errorText(r));
      await reload();
      return r;
    } catch {
      if (inSheet) setSheetError(tSales("stepFailed"));
      else toast.error(tSales("stepFailed"));
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function sendLink(o: OrderDetail) {
    setBusy("send_payment_link");
    try {
      const outcome = await sendOrderPaymentLink(o, tSales("linkDescription", { ref: orderRef(o) }), tSales("linkFailed"));
      if (outcome.kind === "sent") toast.success(outcome.reused ? tSales("linkExisting") : tSales("linkSent"));
      else if (outcome.kind === "copied") toast.success(tSales("linkNoChat"));
      else toast.error(tSales("linkNotSent", { reason: outcome.reason || tSales("linkFailed") }));
      await reload();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : tSales("linkFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function sendUpdate(o: OrderDetail) {
    if (!o.conversation_id || !updateText.trim()) return;
    setBusy("send_update");
    setSheetError(null);
    try {
      const reason = await sendOrderUpdate(o.conversation_id, updateText.trim());
      if (reason) setSheetError(tSales("updateFailed", { reason }));
      else {
        toast.success(tSales("updateSent"));
        setDialog(null);
      }
    } catch {
      setSheetError(tSales("updateFailed", { reason: tSales("stepFailed") }));
    } finally {
      setBusy(null);
    }
  }

  /** Ends the pay-now offer (ie-f): its link can no longer be paid, and the courier can be booked. */
  async function cancelPrepaidOffer(linkId: string) {
    if (!(await confirm({ title: t("prepaid.cancelConfirm"), confirmLabel: t("prepaid.cancel"), destructive: true }))) return;
    setBusy("cancel_prepaid");
    try {
      await paymentLinkAction(linkId, "cancel", t("prepaid.cancelFailed"));
      toast.success(t("prepaid.cancelled"));
      await reload();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t("prepaid.cancelFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function saveNote(o: OrderDetail) {
    const r = await run("note", () => updateOrder(o.id, { note: note.trim() || null }), tOrders("detail.noteSaved"));
    if (r && !r.ok) setNote(o.note ?? "");
  }

  async function confirmCancel(o: OrderDetail) {
    const ok = await confirm({
      title: tSales("cancelTitle", { ref: orderRef(o) }),
      body: <><p>{tSales("cancelBody")}</p><p className="mt-2 text-foreground">{t("cancelAmount", { amount: money(o.total_minor ?? o.subtotal_minor, o.currency) })}</p></>,
      confirmLabel: tSales("cancelOrder"),
      cancelLabel: tSales("keep"),
      destructive: true,
    });
    if (ok) await run("cancel", () => updateOrder(o.id, { status: "cancelled" }), tSales("cancelled"));
  }

  async function confirmShopifyCancel(o: OrderDetail) {
    let email = false;
    const ok = await confirm({
      title: tOrders("shopifyCancel.title", { ref: orderRef(o) }),
      body: (
        <>
          <p>{tOrders("shopifyCancel.body")}</p>
          <label className="mt-3 flex min-h-11 items-start gap-2 text-foreground sm:min-h-0">
            <Checkbox onCheckedChange={(on) => { email = on === true; }} />
            <span>{tOrders("shopifyCancel.email")}</span>
          </label>
        </>
      ),
      confirmLabel: tSales("cancelOrder"),
      cancelLabel: tSales("keep"),
      destructive: true,
    });
    if (!ok) return;
    setBusy("shopify_cancel");
    try {
      const r = await cancelOrderInShopify(o.id, email);
      if (r.ok) toast[r.value === "unclear" ? "warning" : "success"](tOrders(`shopifyCancel.${r.value === "unclear" ? "unclear" : "requested"}`));
      else toast.error(r.code && tTimeline.has(`shopifyCancelReasons.${r.code}`)
        ? tOrders("shopifyCancel.failed", { reason: tTimeline(`shopifyCancelReasons.${r.code}`) }) : errorText(r));
    } catch {
      // Our own answer was lost: the reloaded order says whether the request is open.
      toast.error(tSales("stepFailed"));
    }
    await reload();
    setBusy(null);
  }

  function openSheet(kind: Exclude<SheetKind, null>) {
    setSheetError(null);
    setDialog(kind);
  }

  function start(action: OrderAction, o: OrderDetail) {
    switch (action) {
      case "confirm": void run("confirm", () => updateOrder(o.id, { status: "confirmed" }), tSales("stepDone")); break;
      case "send_payment_link": void sendLink(o); break;
      case "record_payment": setPaying(true); break;
      case "ship": setTracking(""); openSheet("ship"); break;
      case "deliver": void run("deliver", () => deliverOrder(o.id, { from: o.status }), tLife("delivered")); break;
      case "send_update": setUpdateText(tSales(`updateText.${updateTextKey(o.status)}`, { ref: orderRef(o) })); openSheet("update"); break;
      case "cancel": void confirmCancel(o); break;
      case "cancel_and_refund": setRefundNote(""); setOutsideNeeded(false); setOutsideConfirmed(false); openSheet("refund"); break;
      case "change_status": break;
    }
  }

  // A row-menu action starts once its order has loaded (once per opening).
  useEffect(() => {
    if (!order || !intent || handledIntent.current === `${order.id}:${intent}`) return;
    handledIntent.current = `${order.id}:${intent}`;
    const allowed = allowedActions(order, { canAct, canAdmin, canRefund, canRecord });
    const want: OrderAction | null = intent === "step" ? nextStepAction(nextStep(order), allowed)
      : intent === "update" ? "send_update" : intent === "link" ? "send_payment_link" : intent === "pay" ? "record_payment"
        : intent === "cancel" ? "cancel" : allowed.includes("cancel_and_refund") ? "cancel_and_refund" : null;
    if (intent === "refund" && !want) paymentRef.current?.scrollIntoView({ block: "start" });
    else if (want && allowed.includes(want)) start(want, order);
    else toast.error(tLife("notAllowed"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, intent]);

  const back = variant === "page" && (
    <Link href="/commerce/orders" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground max-lg:hidden">
      <ChevronLeft className="h-4 w-4" /> {tOrders("detail.back")}
    </Link>
  );

  if (state === "loading" || (state === "ready" && !order)) return (
      <>
        {variant === "sheet" && <SheetTitle className="sr-only">{tSales("loadingTitle")}</SheetTitle>}
        <OrderViewSkeleton label={tOrders("loading")} inset={variant === "sheet"} />
      </>
    );
  if (state !== "ready" || !order) {
    return (
      <div className="space-y-4">
        {back}
        {variant === "sheet" && <SheetTitle className="sr-only">{tSales("loadingTitle")}</SheetTitle>}
        <div className="flex flex-col items-start gap-3 py-6 text-sm text-muted-foreground">
          <p>{state === "missing" ? tOrders("detail.notFound") : t("loadFailed")}</p>
          {state === "error" && (
            <Button variant="outline" onClick={() => { setState("loading"); void load().catch(() => setState("error")); }}>{t("retry")}</Button>
          )}
        </div>
      </div>
    );
  }

  const ref = orderRef(order);
  const total = order.total_minor ?? order.subtotal_minor;
  const due = amountDue(order);
  const prepaid = order.prepaid_offer ?? null;
  const refundable = amountRefundable(order);
  const allowed = allowedActions(order, { canAct, canAdmin, canRefund, canRecord });
  const step = nextStep(order);
  const primary = nextStepAction(step, allowed);
  const moves = selectableStatuses(order).filter((s) => s !== "confirmed");
  const pay = paymentState(order);
  const address = order.shipping_address;
  const unpaidCod = isUnpaidCodOrder(order);
  // Shown while its link can be cancelled, and for as long as it keeps the goods back (the server's rule).
  const prepaidOpen = prepaid !== null && !prepaid.settled && (prepaid.link_status === "created" || (unpaidCod && Boolean(prepaid.holds))) ? prepaid : null;
  const units = order.items.reduce((n, i) => n + i.quantity, 0);
  const meta = `${tSource(order.source)} · ${tSales("placed", { date: format.dateTime(new Date(order.created_at), { dateStyle: "medium", timeStyle: "short" }), count: units })}`;
  const readOnly = order.read_only === true;
  // A cart finished in the Shopify store: nothing is paid, shipped or returned here either.
  const finished = !!order.finished_at && !order.paid_at;
  const breakdown: Array<[string, number | null]> = order.priced_at || readOnly ? [
    [tLife("subtotal"), order.subtotal_minor],
    ...discountRows(order, tLife),
    ...(order.shipping_minor ? [[tLife("shipping"), order.shipping_minor] as [string, number]] : []),
    ...(order.cod_fee_minor ? [[tLife("codFee"), order.cod_fee_minor] as [string, number]] : []),
    [order.tax_inclusive ? tLife("taxIncluded") : tLife("tax"), order.tax_minor],
  ] : [];

  const actionLabel = (a: OrderAction) => a === "confirm" ? tSales("next.confirm") : a === "ship" ? tSales("next.ship")
    : a === "deliver" ? tSales("next.deliver") : a === "send_payment_link" ? tSales("sendPaymentLink") : a === "record_payment" ? tSales("recordPayment")
      : a === "send_update" ? tSales("sendUpdate") : a === "cancel" ? tSales("cancelOrder") : a === "cancel_and_refund" ? tLife("cancelRefund") : "";
  const MENU_ORDER: OrderAction[] = ["confirm", "send_payment_link", "record_payment", "ship", "deliver", "send_update"];
  const menu = MENU_ORDER.filter((a) => allowed.includes(a) && a !== primary);
  const risky = (["cancel", "cancel_and_refund"] as const).filter((a) => allowed.includes(a));
  const showRefundLink = canRefund && refundable > 0 && !allowed.includes("cancel_and_refund");

  const storeNotice = readOnly && <p className="text-sm text-muted-foreground">{tOrders("store.readOnly", { source: tSource(order.source) })}</p>;

  const actions = readOnly ? order.store_url && (
    <a href={order.store_url} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "outline" }), "min-h-11 shrink-0 sm:min-h-9")}>
      <ExternalLink className="h-4 w-4" /> {tOrders("store.open", { source: tSource(order.source) })}
    </a>
  ) : (
    <div className="flex shrink-0 items-center gap-2">
      {primary && (
        <Button className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={() => start(primary, order)}>
          {busy === primary ? <Loader2 className="h-4 w-4 animate-spin" /> : STEP_ICON[primary]}
          {actionLabel(primary)}
        </Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger aria-label={t("more")} disabled={busy !== null}
          className={cn(buttonVariants({ variant: "outline", size: "icon" }), "size-11 sm:size-9")}>
          <MoreHorizontal className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          {menu.map((a) => (
            <DropdownMenuItem key={a} onClick={() => start(a, order)}>{STEP_ICON[a] ?? <Send className="h-4 w-4" />} {actionLabel(a)}</DropdownMenuItem>
          ))}
          {canAct && moves.map((s: OrderStatus) => (
            <DropdownMenuItem key={s} onClick={() => void run(`status:${s}`, () => updateOrder(order.id, { status: s }), tOrders("detail.statusSaved"))}>
              <Check className="h-4 w-4" /> {t("moveTo", { status: tStatus(s) })}
            </DropdownMenuItem>
          ))}
          {order.conversation_id && isOpen("/inbox") && (
            <DropdownMenuItem onClick={() => router.push(`/inbox?c=${encodeURIComponent(order.conversation_id!)}`)}>
              <MessageSquare className="h-4 w-4" /> {tOrders("detail.openConversation")}
            </DropdownMenuItem>
          )}
          {variant === "sheet" && (
            <DropdownMenuItem onClick={() => router.push(`/commerce/orders/${order.id}`)}>
              <ExternalLink className="h-4 w-4" /> {tSales("openFullPage")}
            </DropdownMenuItem>
          )}
          {(risky.length > 0 || showRefundLink) && <DropdownMenuSeparator />}
          {showRefundLink && (
            <DropdownMenuItem onClick={() => paymentRef.current?.scrollIntoView({ block: "start", behavior: "smooth" })}>
              <Undo2 className="h-4 w-4" /> {tSales("refund")}
            </DropdownMenuItem>
          )}
          {risky.map((a) => (
            <DropdownMenuItem key={a} variant="destructive" onClick={() => start(a, order)}>
              {a === "cancel" ? <X className="h-4 w-4" /> : <Undo2 className="h-4 w-4" />} {actionLabel(a)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  const badges = (
    <div className="flex flex-wrap items-center gap-1.5">
      {order.finished_at ? <FinishedBadge order={order} link /> : <StateBadge tone={STATUS_TONE[order.status]}>{tStatus(order.status)}</StateBadge>}
      {/* A paid order that is not shipped yet has "Paid" for both: said once. */}
      {tPay(pay) !== tStatus(order.status) && !closedUnpaid(order) && <StateBadge tone={PAYMENT_TONE[pay]}>{tPay(pay)}</StateBadge>}
      {order.cod_confirmation && (
        <StateBadge tone={COD_CONFIRM_TONE[order.cod_confirmation]}>{tOrders(`cod.confirmation.${order.cod_confirmation}`)}</StateBadge>
      )}
      {(order.delivery_method === "pickup" || order.delivery_method === "local") && (
        <StateBadge tone="neutral">{tOrders(`delivery.${order.delivery_method}`)}</StateBadge>
      )}
      {order.preorder_ship_date && <StateBadge tone="neutral">{tOrders("preorder.badge", { date: formatShipDate(order.preorder_ship_date, locale) })}</StateBadge>}
      <OrderRiskBadge risk={order.risk} />
      {order.possible_duplicate && <StateBadge tone="warn">{tOrders("duplicate.badge")}</StateBadge>}
    </div>
  );

  const stepLine = step && !primary ? tSales("nextLabel", { step: step === "collect_payment" ? t("waitingForPayment") : tSales(`next.${step}`) })
    : order.status === "fulfilled" ? tSales("complete") : null;

  const itemsPart = (
    <Section title={t("items")}>
      <div className="space-y-2 text-sm">
        {order.items.map((item) => (
          <div key={item.id} className="flex items-start justify-between gap-3">
            <span className="min-w-0 break-words">
              {item.name || item.retailer_id || tOrders("detail.unknownProduct")}{" "}
              <span className="text-muted-foreground">× {item.quantity}</span>
              {item.is_gift && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{tLife("freeGift")}</span>}
            </span>
            <span className="shrink-0 tabular-nums">{money(item.line_total_minor ?? item.unit_price_minor * item.quantity, item.currency)}</span>
          </div>
        ))}
        {breakdown.length > 0 && <hr className="border-border/60" />}
        {breakdown.map(([label, minor]) => (
          <Row key={label} label={label} value={minor === null ? tLife("freeShipping") : minor < 0 ? `−${money(-minor, order.currency)}` : money(minor, order.currency)} muted />
        ))}
        <Row label={tOrders("detail.total")} value={money(total, order.currency)} strong />
        {tenderRows(order, tLife).map(([label, minor]) => (
          <Row key={label} label={label} value={`−${money(-minor, order.currency)}`} muted />
        ))}
      </div>
      {order.priced_at && !readOnly && (
        <div>
          <OrderEditPanel key={`${order.id}:${order.updated_at}`} orderId={order.id} canEdit={canCheckout} onChanged={() => void reload()} />
        </div>
      )}
    </Section>
  );
  const paymentPart = (
    <Section title={t("payment")} sectionRef={paymentRef}>
      <dl className="space-y-1.5 text-sm">
        {prepaid?.settled && <Row label={t("prepaid.discount")} value={`−${money(prepaid.discount_minor, order.currency)}`} />}
        {order.amount_paid_minor > 0 && <Row label={t("paid")} value={money(order.amount_paid_minor, order.currency)} />}
        {order.amount_refunded_minor > 0 && <Row label={t("refunded")} value={money(order.amount_refunded_minor, order.currency)} />}
        {due > 0 && order.status !== "cancelled" && order.status !== "expired" && <Row label={t("due")} value={money(due, order.currency)} strong />}
        {readOnly && order.external_status && <Row label={tOrders("store.status", { source: tSource(order.source) })} value={order.external_status} />}
      </dl>
      {unpaidCod && order.status !== "cancelled" && order.status !== "expired" && (
        <p className="text-sm text-muted-foreground">{tOrders("cod.collect", { amount: money(due, order.currency) })}</p>
      )}
      {prepaid?.settled && <p className="text-sm text-muted-foreground">{t("prepaid.paidOnline")}</p>}
      {prepaidOpen && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted-foreground">
            {t(prepaidOfferText(prepaidOpen), {
              amount: money(prepaidOpen.amount_minor, order.currency),
              time: format.dateTime(new Date(prepaidOpen.expires_at), { dateStyle: "medium", timeStyle: "short" }),
            })}
          </p>
          {canAct && prepaidOpen.link_id && prepaidOpen.link_status === "created" && (
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void cancelPrepaidOffer(prepaidOpen.link_id!)}>
              {busy === "cancel_prepaid" && <Loader2 className="h-4 w-4 animate-spin" />} {t("prepaid.cancel")}
            </Button>
          )}
        </div>
      )}
      {/* A finished cart shows it only when money still arrived for it, so an admin can return it. */}
      {!readOnly && (!finished || timeline?.events.some((e) => e.kind === "payment_exception")) && <OrderPaymentsPanel orderId={order.id} dispatched={order.status === "dispatched" || order.status === "fulfilled"} paidMinor={order.amount_paid_minor} />}
    </Section>
  );
  const shipState = fulfilmentState(order.status);
  const shipmentPart = !readOnly && !finished && (
    <Section title={t("shipment")}>
      <p className="text-sm text-foreground">{shipState === "new" || shipState === "confirmed" ? t("notShipped") : tSales(`ful.${shipState}`)}</p>
      <OrderFulfilmentPanel order={order} canAct={canAct} onChanged={reload} />
    </Section>
  );
  const returnsPart = !readOnly && (canStartReturn(order.status) || returns.length > 0) && (
    <Section title={t("returns")}>
      <OrderReturnsPanel order={order} returns={returns} canAct={canAct} canAdmin={canAdmin} canRefund={canRefund} onChanged={reload} />
    </Section>
  );
  const historyPart = <Section title={t("history")}><OrderTimelinePanel timeline={timeline} items={order.items} /></Section>;
  const where = address ? addressLines(address, order.contact?.name, locale) : [];
  const customerPart = (
    <Section title={t("customer")}>
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-semibold" aria-hidden>
          {(order.contact?.name || order.contact?.phone || "?").charAt(0).toUpperCase()}
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p className="truncate font-medium">{order.contact?.name || tOrders("unknownCustomer")}</p>
          {order.contact?.phone && <p className="truncate text-muted-foreground tabular-nums">{order.contact.phone}</p>}
        </div>
      </div>
      {where.length > 0 && (
        <address className="text-sm not-italic text-muted-foreground">{where.map((line) => <div key={line} className="wrap-break-word">{line}</div>)}</address>
      )}
      {(order.contact || order.conversation_id) && (
        <div className="flex flex-wrap gap-2">
          {order.conversation_id && (
            <AreaLink hide href={`/inbox?c=${encodeURIComponent(order.conversation_id)}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "min-h-11 sm:min-h-8")}>
              <MessageSquare className="h-3.5 w-3.5" /> {tSales("chat")}
            </AreaLink>
          )}
          {order.contact && (
            <AreaLink hide href={`/contacts?contact=${encodeURIComponent(order.contact.id)}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "min-h-11 sm:min-h-8")}>
              <User className="h-3.5 w-3.5" /> {tSales("contact")}
            </AreaLink>
          )}
        </div>
      )}
    </Section>
  );
  const sidePart = (
    <>
      {order.risk && order.risk.level !== "low" && <Section title={tOrders("risk.label")}><OrderRiskBadge risk={order.risk} showReasons /></Section>}
      <Section title={t("notes")}>
        {order.customer_note && (
          <div>
            <h3 className="text-xs font-medium text-muted-foreground">{tOrders("detail.customerNote")}</h3>
            <p className="mt-1 text-sm whitespace-pre-wrap break-words">{order.customer_note}</p>
          </div>
        )}
        {order.extras && (
          <dl className="space-y-1 text-sm">
            <h3 className="text-xs font-medium text-muted-foreground">{tOrders("detail.buyerExtras.title")}</h3>
            {order.extras.delivery_date && (
              <div><dt className="text-xs text-muted-foreground">{tOrders("detail.buyerExtras.deliveryDate")}</dt>
                <dd>{[order.extras.delivery_date, order.extras.delivery_slot].filter(Boolean).join(", ")}</dd></div>
            )}
            {order.extras.note && <div><dt className="text-xs text-muted-foreground">{tOrders("detail.buyerExtras.note")}</dt><dd className="whitespace-pre-wrap break-words">{order.extras.note}</dd></div>}
            {order.extras.gift_message && <div><dt className="text-xs text-muted-foreground">{tOrders("detail.buyerExtras.giftMessage")}</dt><dd className="whitespace-pre-wrap break-words">{order.extras.gift_message}</dd></div>}
            {order.extras.custom.map((c, i) => <div key={i}><dt className="text-xs text-muted-foreground">{c.label}</dt><dd className="break-words">{c.value}</dd></div>)}
          </dl>
        )}
        <div className="space-y-2">
          <Label htmlFor={`order-note-${order.id}`}>{tOrders("detail.note")}</Label>
          <Textarea id={`order-note-${order.id}`} rows={3} maxLength={ORDER_LIMITS.noteMaxLength} value={note} disabled={!canAct}
            placeholder={tOrders("detail.notePlaceholder")} onChange={(e) => setNote(e.target.value)} />
          {canAct && (note.trim() || null) !== (order.note ?? null) && (
            <Button size="sm" className="min-h-11 sm:min-h-8" onClick={() => void saveNote(order)} disabled={busy !== null}>
              {busy === "note" && <Loader2 className="h-4 w-4 animate-spin" />}
              {tOrders("detail.saveNote")}
            </Button>
          )}
        </div>
      </Section>
      <Section title={t("tags")}>
        <OrderTags orderId={order.id} tags={order.tags ?? []} canEdit={canAct} onSaved={(tags) => setOrder((o) => (o ? { ...o, tags } : o))} />
      </Section>
      {order.priced_at && !readOnly && (
        <Section title={t("taxInvoice")}><OrderTaxInvoicePanel order={order} canAct={canAct} onChanged={reload} /></Section>
      )}
    </>
  );

  return (
    // data-support-redact: the customer and order details stay out of Khaga Support notes and screenshots.
    <div className={cn("space-y-5", variant === "sheet" && "px-5 pb-6")} data-support-redact="" data-support-area="commerce.orders.detail">
      {back}
      {variant === "sheet" ? (
        <SheetHeader className="-mx-5 border-b border-border/60 px-5 pt-4 pb-4 pr-12">
          <SheetDescription className="text-xs">{meta}</SheetDescription>
          <SheetTitle className="text-xl font-bold">{tSales("title", { ref })}</SheetTitle>
          {badges}
          {storeNotice}
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="min-w-0 text-xs text-muted-foreground">{stepLine}</span>
            {actions}
          </div>
        </SheetHeader>
      ) : (
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <h1 className="text-large-title text-foreground">{tSales("title", { ref })}</h1>
            {badges}
            <p className="text-sm text-muted-foreground">{meta}</p>
            {stepLine && <p className="text-sm text-muted-foreground">{stepLine}</p>}
            {storeNotice}
          </div>
          {actions}
        </header>
      )}

      {timeline?.events.some((e) => e.kind === "cod_late_answer" && e.detail === "yes") && (
        <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">{tOrders("cod.lateYes")}</p>
      )}

      {order.possible_duplicate && (
        <div className="space-y-3 rounded-2xl border border-border bg-card p-4">
          <p className="text-sm text-foreground wrap-break-word">{tOrders(order.possible_duplicate.names_only ? "duplicate.textNames" : "duplicate.text", { ref: orderRef(order.possible_duplicate) })}</p>
          <div className="flex flex-wrap gap-2">
            <Link href={`/commerce/orders/${order.possible_duplicate.id}`} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "h-auto min-h-11 whitespace-normal sm:min-h-8")}>
              {tOrders("duplicate.open", { ref: orderRef(order.possible_duplicate) })}
            </Link>
            {order.shopify_cancel === "available" && !order.possible_duplicate.names_only && (
              <Button variant="destructive" size="sm" className="h-auto min-h-11 whitespace-normal sm:min-h-8" disabled={busy !== null} onClick={() => void confirmShopifyCancel(order)}>
                {busy === "shopify_cancel" && <Loader2 className="h-4 w-4 animate-spin" />} {tOrders("shopifyCancel.button")}
              </Button>
            )}
          </div>
        </div>
      )}
      {order.shopify_cancel === "requested" && <p role="status" className="rounded-lg bg-muted px-3 py-2 text-sm text-foreground">{tOrders("shopifyCancel.requested")}</p>}

      {variant === "sheet" ? (
        <div className="space-y-4">{customerPart}{itemsPart}{paymentPart}{shipmentPart}{returnsPart}{sidePart}{historyPart}</div>
      ) : (
        // What was bought and what happens to it on the left; who it is for and the team's own notes on the right.
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:grid-rows-[auto_1fr]">
          <div className="lg:col-start-2 lg:row-start-1">{customerPart}</div>
          <div className="space-y-4 lg:col-start-1 lg:row-span-2 lg:row-start-1">{itemsPart}{paymentPart}{shipmentPart}{returnsPart}{historyPart}</div>
          <div className="space-y-4 lg:col-start-2 lg:row-start-2">{sidePart}</div>
        </div>
      )}

      <ActionSheet open={dialog === "ship"} onClose={() => !busy && setDialog(null)} error={sheetError}
        title={tSales("shipTitle", { ref })} description={tSales("trackingHelp")}
        footer={<>
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={() => setDialog(null)}>{tSales("cancel")}</Button>
          <Button className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={async () => {
            const r = await run("ship", () => dispatchOrder(order.id, { from: order.status, tracking_note: tracking.trim() || null }), tLife("dispatched"), true);
            if (r?.ok) setDialog(null);
          }}>
            {busy === "ship" && <Loader2 className="h-4 w-4 animate-spin" />} {tSales("next.ship")}
          </Button>
        </>}>
        <div className="space-y-1.5">
          <Label htmlFor="ship-tracking">{tSales("tracking")}</Label>
          <Input id="ship-tracking" maxLength={TRACKING_MAX} value={tracking} onChange={(e) => setTracking(e.target.value)}
            placeholder={tLife("trackingPlaceholder")} />
        </div>
      </ActionSheet>

      <ActionSheet open={dialog === "update"} onClose={() => !busy && setDialog(null)} error={sheetError}
        title={tSales("updateTitle")} description={tSales("updateHelp")}
        footer={<>
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={() => setDialog(null)}>{tSales("cancel")}</Button>
          <Button className="min-h-11 sm:min-h-9" disabled={busy !== null || !updateText.trim() || !order.conversation_id} onClick={() => void sendUpdate(order)}>
            {busy === "send_update" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} {tSales("updateSend")}
          </Button>
        </>}>
        <Label htmlFor="order-update-text" className="sr-only">{tSales("updateTitle")}</Label>
        <Textarea id="order-update-text" rows={5} maxLength={1000} value={updateText} onChange={(e) => setUpdateText(e.target.value)} />
      </ActionSheet>

      <ActionSheet open={dialog === "refund"} onClose={() => !busy && setDialog(null)} error={sheetError}
        title={t("refundTitle", { ref })} description={t("refundAmount", { amount: money(refundable, order.currency) })}
        footer={<>
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={() => setDialog(null)}>{tSales("keep")}</Button>
          <Button variant="destructive" className="min-h-11 bg-destructive text-white hover:bg-destructive/90 sm:min-h-9"
            disabled={busy !== null || (outsideNeeded && !outsideConfirmed)} onClick={async () => {
              const r = await run("cancel_and_refund", () => cancelAndRefundOrder(order.id, refundNote.trim() || null, outsideNeeded && outsideConfirmed),
                (v) => (v.refundIds.length === 0 && v.refundedOutside ? tLife("cancelRefundDoneOutside") : tLife("cancelRefundDone")), true);
              if (r?.ok) setDialog(null);
            }}>
            {busy === "cancel_and_refund" && <Loader2 className="h-4 w-4 animate-spin" />} {tLife("cancelRefundGo")}
          </Button>
        </>}>
        <div className="space-y-1.5">
          <Label htmlFor="refund-note">{tLife("refundNotePlaceholder")}</Label>
          <Textarea id="refund-note" rows={3} maxLength={500} value={refundNote} onChange={(e) => setRefundNote(e.target.value)} />
        </div>
        {outsideNeeded && (
          <div className="space-y-2 rounded-lg bg-muted p-3">
            <p className="text-xs text-muted-foreground">{tLife("cancelRefundOutsideNeeded")}</p>
            <label className="flex min-h-11 items-start gap-2 text-sm sm:min-h-0">
              <Checkbox checked={outsideConfirmed} onCheckedChange={(v) => setOutsideConfirmed(v === true)} />
              <span>{tLife("cancelRefundOutsideConfirm")}</span>
            </label>
          </div>
        )}
      </ActionSheet>

      <OfflinePaymentDialog orderId={order.id} currency={order.currency} dueMinor={due}
        open={paying} onOpenChange={setPaying} onRecorded={() => void reload()} />
    </div>
  );
}

/** The order over the list, in a sheet from the right. */
export function OrderSheet({ orderId, open, onOpenChange, onChanged, intent = null }: {
  orderId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
  /** An action picked from the list's row menu. */
  intent?: OrderIntent | null;
}) {
  return (
    <Sheet open={open && orderId !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="lg" className="w-full gap-0 overflow-y-auto p-0">
        {orderId && <OrderView key={orderId} orderId={orderId} onChanged={onChanged} variant="sheet" intent={intent} />}
      </SheetContent>
    </Sheet>
  );
}

/** An order action that takes input: a sheet that stays open and shows what went wrong on failure. */
function ActionSheet({ open, onClose, title, description, error, footer, children }: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  error: string | null;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="right" size="md" className="w-full">
        <SheetHeader className="pr-12">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4">
          {children}
          {error && <InlineError message={error} className="py-4" />}
        </div>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">{footer}</SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function Section({ title, children, sectionRef }: { title: string; children: ReactNode; sectionRef?: RefObject<HTMLElement | null> }) {
  return (
    <section ref={sectionRef} className="scroll-mt-4 space-y-3 rounded-2xl border border-border bg-card p-4">
      <h2 className="text-[15px] font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, value, strong = false, muted = false }: { label: string; value: string; strong?: boolean; muted?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-3", strong && "font-semibold", muted && "text-muted-foreground")}>
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

/** Placeholders shaped like the order while it loads. */
function OrderViewSkeleton({ label, inset }: { label: string; inset: boolean }) {
  return (
    <div className={cn("space-y-6", inset && "p-5")} aria-busy="true" aria-label={label}>
      <div className="space-y-2">
        <div className="h-7 w-48 animate-pulse rounded-md bg-muted" />
        <div className="flex gap-2"><div className="h-5 w-20 animate-pulse rounded-full bg-muted" /><div className="h-5 w-24 animate-pulse rounded-full bg-muted" /></div>
      </div>
      {[0, 1, 2].map((i) => (
        <div key={i} className="space-y-2">
          <div className="h-4 w-24 animate-pulse rounded bg-muted" />
          <div className="h-4 w-full animate-pulse rounded bg-muted" />
          <div className="h-4 w-2/3 animate-pulse rounded bg-muted" />
        </div>
      ))}
    </div>
  );
}
