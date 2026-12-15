"use client";

/**
 * Payment requests sent inside WhatsApp chats (WhatsApp Pay), newest first:
 * from an agent, a flow step, a booking or a shop order. Re-check looks the
 * payment up at Meta and Razorpay; Cancel verifies first, so a request already
 * paid is settled instead. Rendered only while WhatsApp Pay is switched on.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Ban, CreditCard, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { PageLoading } from "@/components/ui/page-loading";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan } from "@/hooks/use-can";
import { formatMoney } from "@/lib/format/money";
import { cancelPayRequest, listPayRequests, PAY_REQUEST_STATUSES, recheckPayRequest, type PayRequestItem, type PayRequestStatus } from "./payment-api";

const TONE: Record<PayRequestStatus, string> = {
  claimed: "bg-muted text-muted-foreground",
  sent: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  paid: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  failed: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  cancelled: "bg-muted text-muted-foreground",
  expired: "bg-muted text-muted-foreground",
  rejected: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  unknown: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
};
const SOURCE = { agent: "sourceChat", flow: "sourceFlow", booking: "sourceBooking", order: "sourceOrder" } as const;
const ALL = "__all__";

/** What a member may do with a request in this status: look it up until it is settled, cancel it only while it waits for payment. */
export function PayRequestActions({ status, busy, onAct }: { status: PayRequestStatus; busy: boolean; onAct: (action: "recheck" | "cancel") => void }) {
  const t = useTranslations("Payments.payInChat");
  return (
    <div className="flex justify-end gap-1">
      {status !== "paid" && status !== "rejected" && (
        <Button variant="ghost" size="icon-sm" disabled={busy} onClick={() => onAct("recheck")} title={t("recheck")} aria-label={t("recheck")}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        </Button>
      )}
      {status === "sent" && (
        <Button variant="ghost" size="icon-sm" disabled={busy} onClick={() => onAct("cancel")} title={t("cancel")} aria-label={t("cancel")}>
          <Ban className="h-4 w-4" />
        </Button>
      )}
    </div>
  );
}

export function PayRequestsTable() {
  const t = useTranslations("Payments.payInChat");
  const tl = useTranslations("Payments.list");
  const confirm = useConfirm();
  const format = useFormatter();
  const locale = useLocale();
  const canAct = useCan("send-messages");
  const [status, setStatus] = useState(ALL);
  const [items, setItems] = useState<PayRequestItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [working, setWorking] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const page = await listPayRequests({ status: status === ALL ? undefined : status }, t("loadFailed"));
      setItems(page.requests);
      setNext(page.next_before);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [status, t]);

  useEffect(() => { void load(); }, [load]);

  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await listPayRequests({ status: status === ALL ? undefined : status, before: next }, t("loadFailed"));
      setItems((prev) => [...prev, ...page.requests.filter((r) => !prev.some((p) => p.id === r.id))]);
      setNext(page.next_before);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("loadFailed"));
    } finally {
      setLoadingMore(false);
    }
  };

  const act = async (item: PayRequestItem, action: "recheck" | "cancel") => {
    if (action === "cancel" && !(await confirm({
      title: t("cancelConfirmTitle"), body: t("cancelConfirmBody"), confirmLabel: t("cancel"), destructive: true,
    }))) return;
    setWorking(item.id);
    try {
      let updated: PayRequestItem;
      if (action === "recheck") {
        const result = await recheckPayRequest(item.id, tl("actionFailed"));
        updated = result.request;
        toast.success(result.changed ? t("rechecked", { status: t(`statuses.${updated.status}`) }) : t("unchanged"));
      } else {
        const result = await cancelPayRequest(item.id, tl("actionFailed"));
        updated = result.request;
        toast.success(result.cancelled ? t("cancelled") : t("foundPaid"));
      }
      setItems((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : tl("actionFailed"));
    } finally {
      setWorking(null);
    }
  };

  const options = [{ value: ALL, label: tl("allStatuses") }, ...PAY_REQUEST_STATUSES.map((s) => ({ value: s as string, label: t(`statuses.${s}`) }))];
  return (
    <div className="space-y-4">
      <Select items={options} value={status} onValueChange={(v) => setStatus(v ? String(v) : ALL)}>
        <SelectTrigger className="w-52 max-w-full" aria-label={tl("statusFilter")}><SelectValue /></SelectTrigger>
        <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
      </Select>
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        {loading ? (
          <PageLoading rows={3} />
        ) : items.length === 0 ? (
          <EmptyState icon={CreditCard} title={t("empty")} />
        ) : (
          <Table className="[&_td]:px-3.5 [&_td]:py-2.5">
            <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
              <TableRow>
                <TableHead>{t("colCreated")}</TableHead>
                <TableHead>{t("colAmount")}</TableHead>
                <TableHead>{t("colItem")}</TableHead>
                <TableHead>{t("colStatus")}</TableHead>
                <TableHead>{t("colSource")}</TableHead>
                <TableHead className="text-right">{t("colActions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody data-support-redact="">
              {items.map((item) => {
                const source = t(SOURCE[item.origin]);
                const href = item.order_id ? `/commerce/orders/${item.order_id}` : item.conversation_id ? `/inbox?c=${item.conversation_id}` : null;
                return (
                  <TableRow key={item.id}>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {format.dateTime(new Date(item.created_at), { dateStyle: "medium", timeStyle: "short" })}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-medium tabular-nums">{formatMoney(item.amount_minor, item.currency, { locale })}</TableCell>
                    <TableCell className="max-w-[240px] truncate text-sm">{item.items[0]?.name ?? "—"}</TableCell>
                    <TableCell><Badge variant="secondary" className={TONE[item.status]}>{t(`statuses.${item.status}`)}</Badge></TableCell>
                    <TableCell className="text-xs">
                      {href ? <Link href={href} className="text-primary hover:underline">{source}</Link> : <span className="text-muted-foreground">{source}</span>}
                    </TableCell>
                    <TableCell className="text-right">
                      {canAct && (
                        <PayRequestActions status={item.status} busy={working === item.id} onAct={(action) => void act(item, action)} />
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
      {next && !loading && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {tl("loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
}
