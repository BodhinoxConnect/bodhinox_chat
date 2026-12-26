"use client";

import { useFormatter, useLocale, useTranslations } from "next-intl";
import { FileText } from "lucide-react";

import { formatMoney } from "@/lib/format/money";
import { isOrderStatus } from "@/lib/commerce/order-format";
import { documentUrl, type OrderTimeline } from "./order-api";

const KNOWN_EVENTS = new Set([
  "status_changed", "feedback", "document_issued", "return_requested", "return_received", "return_inspected", "return_closed",
  "return_rejected", "return_refund_requested", "return_refunded_outside",
  // Courier shipments (Phase 9): created, cancelled, an admin-accepted tracking correction, a pickup asked for again.
  "shipment_created", "shipment_cancelled", "shipment_correction_accepted", "shipment_pickup_requested",
  // Cash on delivery chosen at checkout; Razorpay refused the checkout payment link (the order closed).
  "cod_confirmed", "payment_link_failed",
  // A zero-total order confirmed paid at checkout, with nothing to pay.
  "free_order",
  // The customer answered the COD confirmation buttons on WhatsApp (a "no" does not cancel the order).
  "cod_customer_confirmed", "cod_customer_declined",
  // v1.4-d: that answer written to the WooCommerce order (its status may have been kept), or why it could not be.
  "store_answer_saved", "store_answer_failed",
  // A team member created the order by hand (Sales → Orders → New order).
  "manual_created", "buyer_tax_updated",
  // v1.5-g: the AI agent took the order; its reply certainly did not go, so the order was closed.
  "ai_created", "ai_reply_not_sent",
  // A team member edited the order's lines before dispatch (Store Phase 5).
  "order_edited",
  // ie-f: a cash-on-delivery order paid online with the pay-now discount.
  "cod_prepaid_paid",
  // v3.1-f: nobody answered the COD question (why it was only tagged is the detail), the automatic cancel here or in WooCommerce,
  // and an answer that came after it.
  "cod_unconfirmed", "cod_auto_cancelled", "cod_auto_cancel_requested", "cod_late_answer", "store_cancel_saved", "store_cancel_failed",
<<<<<<< HEAD
  // 340: a WhatsApp cart finished in the Shopify store, or why it got no link to it.
  "finished_in_store", "shopify_link_failed",
=======
  // B02 329 c: an admin asked Shopify to cancel a duplicate order, and how it ended (a refusal's reason is the detail).
  "shopify_cancel_requested", "shopify_cancel_refused", "shopify_cancel_done", "shopify_cancel_not_done", "shopify_cancel_unclear",
>>>>>>> origin/b/feat/b02-product-templates
  // Checkout, payments and refunds.
  "priced", "reserved", "released", "expired",
  "tender_applied", "tender_returned", "payment_captured", "payment_recorded",
  "paid_with_credit", "late_payment_restocked", "coupon_over_limit", "payment_exception",
  "refund_requested", "refund_retried", "refund_processed", "refund_failed",
  "refund_restocked", "refund_external", "refund_to_store_credit",
]);

/** The events whose detail is a code, and the texts that explain it. */
const DETAIL_TEXTS: Record<string, string> = {
  store_answer_failed: "storeAnswerReasons", store_answer_saved: "storeAnswerReasons",
  store_cancel_failed: "storeAnswerReasons", store_cancel_saved: "storeAnswerReasons",
  shopify_cancel_requested: "shopifyCancelReasons", shopify_cancel_refused: "shopifyCancelReasons",
  cod_unconfirmed: "codFollowupReasons", cod_late_answer: "lateAnswers",
};

/** The order's history, its documents and how each customer notice went. */
export function OrderTimelinePanel({ timeline, items = [] }: { timeline: OrderTimeline | null; items?: Array<{ id: string; name: string | null; retailer_id: string | null }> }) {
  const t = useTranslations("Commerce.orders.timeline");
  const tFail = useTranslations("FailureReasons");
  const tStatus = useTranslations("Commerce.orders.statuses");
  const tTracking = useTranslations("Commerce.shipmentExceptions.statuses");
  const format = useFormatter();
  const locale = useLocale();
  if (!timeline) return null;
  /** A failed Shopify link names the order line (`item_` and its id) or says why (a code). */
  const linkFailure = (detail: string) => {
    const line = items.find((i) => detail === `item_${i.id.replaceAll("-", "")}`);
    return line?.name || line?.retailer_id || (t.has(`messageReasons.${detail}`) ? t(`messageReasons.${detail}`) : null);
  };
  const status = (s: string | null) => (s && isOrderStatus(s) ? tStatus(s) : s ?? "");
  const messageReason = (reason: string) => (tFail.has(`reasons.${reason}.title`) ? tFail(`reasons.${reason}.title`)
    : t.has(`messageReasons.${reason}`) ? t(`messageReasons.${reason}`) : t("messageReasons.other"));
  const money = (minor: number, currency: string) => {
    return formatMoney(minor, currency, { locale });
  };

  return (
    <div className="space-y-4">
      {timeline.documents.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">{t("documents")}</h3>
          <ul className="space-y-1">
            {timeline.documents.map((d) => (
              <li key={d.id}>
                <a href={documentUrl(d.id)} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
                  <FileText className="h-4 w-4" />
                  {t(`documentKinds.${d.kind}`)} {d.number} · {money(d.total_minor, d.currency)}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-2">
        {timeline.events.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("empty")}</p>
        ) : (
          <ol className="space-y-2 border-s border-border ps-3">
            {timeline.events.map((e) => (
              <li key={e.id} className="text-sm">
                <div className="text-foreground">
                  {e.kind === "status_changed"
                    ? t("statusChanged", { from: status(e.from_status), to: status(e.to_status) })
                    : KNOWN_EVENTS.has(e.kind) ? t(`events.${e.kind}`) : t("events.other")}
                  {e.kind === "shipment_correction_accepted" && e.detail && tTracking.has(e.detail) ? ` · ${tTracking(e.detail)}` : null}
                  {DETAIL_TEXTS[e.kind] && e.detail && t.has(`${DETAIL_TEXTS[e.kind]}.${e.detail}`) ? ` · ${t(`${DETAIL_TEXTS[e.kind]}.${e.detail}`)}` : null}
                  {e.kind === "shopify_link_failed" && e.detail && linkFailure(e.detail) ? ` · ${linkFailure(e.detail)}` : null}
                </div>
                <div className="text-xs text-muted-foreground">
                  {format.dateTime(new Date(e.created_at), { dateStyle: "medium", timeStyle: "short" })}
                  {" · "}
                  {e.actor === "staff" ? t("byStaff", { name: e.actor_name ?? t("teamMember") }) : t(`actors.${e.actor === "customer" ? "customer" : "system"}`)}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>

      {timeline.messages.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">{t("messages")}</h3>
          <ul className="space-y-1 text-sm">
            {timeline.messages.map((m) => (
              <li key={m.kind} className="flex flex-wrap justify-between gap-2">
                <span>{t.has(`messageKinds.${m.kind}`) ? t(`messageKinds.${m.kind}`) : m.kind}</span>
                <span className="text-xs text-muted-foreground">
                  {t.has(`messageStatuses.${m.status}`) ? t(`messageStatuses.${m.status}`) : m.status}
                  {/* A download link that could not be sent: say what the store must do. */}
                  {m.kind === "digital_delivery" && m.status === "blocked" && m.reason === "no_template"
                    ? ` · ${t("digitalNeedsTemplate")}` : m.reason ? ` · ${messageReason(m.reason)}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
