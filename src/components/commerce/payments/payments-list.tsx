"use client";

/**
 * The Payments page: one switch between payment links and received payments (customer payments and
 * refunds, agents and above); the exception queue and reconciliation report (admins) open from the "..." menu.
 *
 * Payment links, newest first. 'Check status' settles a link with Razorpay:
 * an unknown create is looked up by its reference before anything is created
 * again, and a live link is re-read, which may show it paid. Paid is only ever
 * set by Razorpay's verified answer, and money is credited to an order only
 * after the payment itself is verified.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  AlertTriangle, Ban, Banknote, Bell, Copy, CreditCard, Loader2, MessageSquare, MoreHorizontal, Plus, RefreshCw, Scale, Search, Send, ShoppingBag, User,
} from "lucide-react";

import { useAreaAccess } from "@/hooks/use-area";
import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { AreaLink } from "@/components/auth/area-link";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { getOrder } from "@/components/commerce/orders/order-api";
import { OfflinePaymentDialog } from "./offline-payment-dialog";
import { OptionSelect } from "@/components/ui/option-select";
import { FilterChips, FilterField, FiltersPanel } from "@/components/commerce/filter-panel";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { minorToDecimalString } from "@/lib/commerce/money";
import { amountDue } from "@/lib/commerce/order-state";
import { formatMoney } from "@/lib/format/money";
import { CreatePaymentLinkDialog } from "./create-payment-link-dialog";
import { CustomerPaymentsTable } from "./customer-payments-table";
import { ExceptionsQueue } from "./exceptions-queue";
import { ReconciliationReport } from "./reconciliation-report";
import {
  createPaymentLinkWithSend, fetchLinkStats, listPaymentLinks, LIVE_LINK, PAYMENT_LINK_STATUSES, paymentLinkAction, RECONCILABLE, requestItemsEnabled, sendPaymentLink,
  type LinkStatsRow, type PaymentLinkItem, type PaymentLinkStatus,
} from "./payment-api";
import { PaymentStatusBadge } from "./payment-status-badge";
import { PayRequestsTable } from "./pay-requests-table";
import { whatsappPayUiEnabled } from "@/lib/payments/whatsapp-pay/enabled";
import { PageHeader } from "@/components/ui/page-header";
import { PageLoading } from "@/components/ui/page-loading";
import { EmptyState } from "@/components/ui/empty-state";


const SWITCH = ["links", "payments"] as const; // the main switch; "in-chat" joins it when WhatsApp Pay is on
type View = (typeof SWITCH)[number] | "in-chat" | "exceptions" | "reconciliation";

export function PaymentsList() {
  const t = useTranslations("Payments.list");
  const tTabs = useTranslations("Payments.tabs");
  const isAdmin = useCan("edit-settings");
  const canAct = useCan("send-messages");
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<View>("links");
  const payInChat = whatsappPayUiEnabled();
  const extra = view === "exceptions" || view === "reconciliation";
  return (
    <div data-support-area="commerce.payments" className="space-y-5">
      <PageHeader className="mb-0" titleInBar title={t("title")}
        primaryAction={canAct && view === "links" ? (
          <Button className="min-h-11 sm:min-h-9" onClick={() => setCreating(true)}><Plus className="h-4 w-4" /> {t("new")}</Button>
        ) : undefined}
        moreActions={isAdmin ? [
          { label: tTabs("exceptions"), icon: AlertTriangle, onSelect: () => setView("exceptions") },
          { label: tTabs("reconciliation"), icon: Scale, onSelect: () => setView("reconciliation") },
        ] : undefined}>
        {/* One switch; Exceptions and Reconciliation (from "...") leave it unselected and show their own heading. */}
        <SegmentedControl aria-label={tTabs("view")} value={view} onValueChange={setView}
          options={[
            { value: "links" as View, label: tTabs("links") },
            ...(payInChat ? [{ value: "in-chat" as View, label: tTabs("payInChat") }] : []),
            { value: "payments" as View, label: tTabs("payments") },
          ]} />
      </PageHeader>
      <div className="space-y-4">
        {extra && <h2 className="text-lg font-semibold tracking-tight text-foreground">{tTabs(view)}</h2>}
        {view === "links" && <PaymentLinksList createOpen={creating} onCreateOpenChange={setCreating} />}
        {payInChat && view === "in-chat" && <PayRequestsTable />}
        {view === "payments" && <CustomerPaymentsTable />}
        {isAdmin && view === "exceptions" && <ExceptionsQueue />}
        {isAdmin && view === "reconciliation" && <ReconciliationReport />}
      </div>
    </div>
  );
}

/** The four summary cards over every link (one currency: the workspace's, else the most used). */
function LinkStatsCards({ stats }: { stats: LinkStatsRow[] }) {
  const t = useTranslations("Sales.payments");
  const locale = useLocale();
  const { defaultCurrency } = useAuth();
  if (stats.length === 0) return null;
  const row = stats.find((s) => s.currency === defaultCurrency) ?? stats[0];
  const money = (minor: number) => {
    return formatMoney(minor, row.currency, { locale });
  };
  const closed = row.paid.count + row.expired.count;
  const others = stats.filter((s) => s.currency !== row.currency).map((s) => s.currency);
  return (
    <div className="space-y-1.5">
      {/* One strip, read left to right: what came in, what is still open, what was missed. */}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-2xl bg-muted/60 px-4 py-3 lg:grid-cols-4">
        {([
          [t("collected"), money(row.paid.amount_minor), t("paidCount", { count: row.paid.count })],
          [t("waiting"), money(row.pending.amount_minor), t("pendingCount", { count: row.pending.count })],
          [t("expired"), money(row.expired.amount_minor), t("expiredCount", { count: row.expired.count })],
          [t("paidRate"), closed ? `${Math.round((row.paid.count / closed) * 100)}%` : "–", t("ofClosed")],
        ] as const).map(([name, figure, detail]) => (
          <div key={name} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{name}</dt>
            <dd className="truncate text-[17px] font-semibold tabular-nums text-foreground">{figure}</dd>
            <dd className="truncate text-xs text-muted-foreground">{detail}</dd>
          </div>
        ))}
      </dl>
      {others.length > 0 && <p className="text-xs text-muted-foreground">{t("otherCurrencies", { list: others.join(", ") })}</p>}
    </div>
  );
}


/** The item lines of a link (backlog 332), folded away under what it is for. */
export function LinkItems({ link }: { link: PaymentLinkItem }) {
  const t = useTranslations("Payments.list");
  const locale = useLocale();
  if (!link.items?.length) return null;
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="min-h-6 w-fit cursor-pointer rounded-md py-1 hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">{t("itemsCount", { count: link.items.length })}</summary>
      <ul className="space-y-0.5 pb-1 whitespace-normal">
        {link.items.map((item, i) => (
          <li key={i} className="wrap-anywhere">{item.name}: <span className="tabular-nums">{item.quantity} &times; {formatMoney(item.unit_amount_minor, link.currency, { locale })}</span></li>
        ))}
      </ul>
    </details>
  );
}

/** What a link is for: its description, else the names of its items. */
const linkTitle = (link: PaymentLinkItem) => link.description || link.items?.map((item) => item.name).join(", ");

/** The request for a new link like a closed one. Without its lines (the switch was turned off meanwhile) it is for the same amount. */
export const sendAgainBody = (link: PaymentLinkItem, withItems: boolean) => ({
  amount: minorToDecimalString(link.amount_minor, link.currency), currency: link.currency,
  description: link.description ?? undefined,
  ...(link.items && withItems ? { items: link.items } : {}),
  ...(link.order_id ? { order_id: link.order_id } : {}),
  ...(link.conversation_id ? { conversation_id: link.conversation_id, send: true }
    : link.contact_id && !link.order_id ? { contact_id: link.contact_id } : {}),
});

/** Payment links, newest first (agents and above). */
export function PaymentLinksList({ createOpen, onCreateOpenChange }: { createOpen: boolean; onCreateOpenChange: (open: boolean) => void }) {
  const { isOpen } = useAreaAccess();
  const t = useTranslations("Payments.list");
  const ts = useTranslations("Sales.payments");
  const tStatus = useTranslations("Payments.statuses");
  const confirm = useConfirm();
  const format = useFormatter();
  const locale = useLocale();
  const canAct = useCan("send-messages");
  const canAdmin = useCan("edit-settings");
  const [status, setStatus] = useState("");
  const [draft, setDraft] = useState("");
  const [q, setQ] = useState("");
  const [links, setLinks] = useState<PaymentLinkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [stats, setStats] = useState<{ stats: LinkStatsRow[]; by_status: Partial<Record<PaymentLinkStatus, number>> } | null>(null);
  const [paying, setPaying] = useState<{ orderId: string; currency: string; due: number } | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(draft.trim()), 300);
    return () => clearTimeout(timer);
  }, [draft]);

  const loadStats = useCallback(async () => {
    setStats(await fetchLinkStats().catch(() => null));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const page = await listPaymentLinks({ status: status || undefined, q: q || undefined }, t("loadFailed"));
      setLinks(page);
      setMore(page.length === 50);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [status, q, t]);

   
  useEffect(() => { void load(); }, [load]);
   
  useEffect(() => { void loadStats(); }, [loadStats]);

  const loadMore = async () => {
    const last = links[links.length - 1];
    if (!last) return;
    setLoadingMore(true);
    try {
      const page = await listPaymentLinks({ status: status || undefined, q: q || undefined, before: last.created_at }, t("loadFailed"));
      setLinks((prev) => [...prev, ...page.filter((p) => !prev.some((l) => l.id === p.id))]);
      setMore(page.length === 50);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("loadFailed"));
    } finally {
      setLoadingMore(false);
    }
  };

  const replace = (updated: PaymentLinkItem) => setLinks((prev) => prev.map((l) => (l.id === updated.id ? updated : l)));

  const act = async (link: PaymentLinkItem, action: "reconcile" | "cancel") => {
    if (action === "cancel" && !(await confirm({ title: t("cancelConfirm"), confirmLabel: t("cancel"), destructive: true }))) return;
    setWorking(link.id);
    try {
      const updated = await paymentLinkAction(link.id, action, t("actionFailed"));
      replace(updated);
      toast.success(action === "cancel" ? t("cancelled") : t("reconciled", { status: tStatus(updated.status) }));
      void loadStats();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("actionFailed"));
    } finally {
      setWorking(null);
    }
  };

  const remind = async (link: PaymentLinkItem) => {
    setWorking(link.id);
    try {
      const send = await sendPaymentLink(link.id, crypto.randomUUID(), t("actionFailed"));
      if (send.status === "sent") toast.success(ts("reminderSent"));
      else toast.error(ts("reminderFailed", { reason: "error" in send ? send.error : "" }));
    } catch {
      // The request itself failed (network): the outcome is unknown, so nothing is retried here.
      toast.error(t("actionFailed"));
    } finally {
      setWorking(null);
    }
  };

  /** A closed link cannot come back: a new one for the same amount, customer and order is made (and sent into its chat). */
  const sendAgain = async (link: PaymentLinkItem) => {
    setWorking(link.id);
    try {
      const { link: fresh, send } = await createPaymentLinkWithSend({
        ...sendAgainBody(link, !!link.items && await requestItemsEnabled(t("actionFailed"))),
        client_request_id: crypto.randomUUID(),
      }, t("actionFailed"));
      setLinks((prev) => [fresh, ...prev.filter((l) => l.id !== fresh.id)]);
      if (send?.status === "sent") toast.success(ts("sentAgain"));
      else if (send) toast.error(ts("reminderFailed", { reason: "error" in send ? send.error : "" }));
      else toast.success(ts("madeAgain"));
      void loadStats();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("actionFailed"));
    } finally {
      setWorking(null);
    }
  };

  const recordPayment = async (link: PaymentLinkItem) => {
    if (!link.order_id) return;
    const r = await getOrder(link.order_id).catch(() => null);
    if (!r) { toast.error(t("actionFailed")); return; }
    if (!r.ok) { toast.error(t("actionFailed")); return; }
    const o = r.value;
    setPaying({ orderId: o.id, currency: o.currency, due: amountDue(o) });
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  const count = (s: string) => (s === "" ? Object.values(stats?.by_status ?? {}).reduce((a, b) => a + (b ?? 0), 0) : stats?.by_status[s as PaymentLinkStatus] ?? 0);
  const segLabel = (s: string) => (s === "" ? ts("all") : s === "created" ? ts("pending") : tStatus(s));

  // A link's copy button and "..." menu, the same on a phone row and in the table.
  const rowActions = (link: (typeof links)[number]) => {
    const live = LIVE_LINK.has(link.status);
    const closedUnpaid = link.status === "expired" || link.status === "cancelled" || link.status === "failed";
    return (
      <div className="flex justify-end gap-1">
        {link.short_url && !closedUnpaid && (
          <Button variant="ghost" size="icon-sm" className="max-sm:size-11" onClick={() => void copy(link.short_url!)} title={t("copy")} aria-label={t("copy")}>
            <Copy className="h-4 w-4" />
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger aria-label={ts("linkActions")} disabled={working === link.id}
            className="inline-flex size-11 items-center sm:size-7 justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
            {working === link.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {link.short_url && live && <DropdownMenuItem onClick={() => void copy(link.short_url!)}><Copy className="h-4 w-4" /> {t("copy")}</DropdownMenuItem>}
            {canAct && live && link.conversation_id && (
              <DropdownMenuItem onClick={() => void remind(link)}><Bell className="h-4 w-4" /> {ts("sendReminder")}</DropdownMenuItem>
            )}
            {canAdmin && live && link.order_id && (
              <DropdownMenuItem onClick={() => void recordPayment(link)}><Banknote className="h-4 w-4" /> {ts("recordPayment")}</DropdownMenuItem>
            )}
            {canAct && RECONCILABLE.has(link.status) && (
              <DropdownMenuItem onClick={() => void act(link, "reconcile")}><RefreshCw className="h-4 w-4" /> {link.provider === "payu" ? t("reconcilePayu") : t("reconcile")}</DropdownMenuItem>
            )}
            {canAct && closedUnpaid && (
              <DropdownMenuItem onClick={() => void sendAgain(link)}><Send className="h-4 w-4" /> {ts("sendAgain")}</DropdownMenuItem>
            )}
            {link.order_id && (
              <DropdownMenuItem render={<Link href={`/commerce/orders/${link.order_id}`} />}><ShoppingBag className="h-4 w-4" /> {ts("openOrder")}</DropdownMenuItem>
            )}
            {link.conversation_id && isOpen("/inbox") && (
              <DropdownMenuItem render={<Link href={`/inbox?c=${link.conversation_id}`} />}><MessageSquare className="h-4 w-4" /> {ts("openChat")}</DropdownMenuItem>
            )}
            {link.contact_id && isOpen("/contacts") && (
              <DropdownMenuItem render={<Link href={`/contacts?contact=${link.contact_id}`} />}><User className="h-4 w-4" /> {ts("openContact")}</DropdownMenuItem>
            )}
            {canAct && live && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => void act(link, "cancel")}><Ban className="h-4 w-4" /> {ts("expireNow")}</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {stats && <LinkStatsCards stats={stats.stats} />}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-36 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={ts("search")} aria-label={ts("search")}
            maxLength={100} className="min-h-11 pl-8 sm:min-h-9" />
        </div>
        <FiltersPanel count={status ? 1 : 0} onClear={() => setStatus("")}>
          <FilterField label={t("statusFilter")}>
            <OptionSelect aria-label={t("statusFilter")} value={status} onValueChange={setStatus}
              options={["", ...PAYMENT_LINK_STATUSES].map((s) => ({ value: s, label: stats ? `${segLabel(s)} (${count(s)})` : segLabel(s) }))} />
          </FilterField>
        </FiltersPanel>
        <span className="hidden flex-1 sm:block" />
      </div>
      <FilterChips chips={status ? [{ key: "status", label: segLabel(status), clear: () => setStatus("") }] : []} onClearAll={() => setStatus("")} />

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        {loading ? (
          <PageLoading rows={3} />
        ) : links.length === 0 ? (
          <EmptyState
            icon={CreditCard}
            title={status || q ? ts("noMatches") : t("empty")}
            body={status || q ? undefined : t("emptyHelp")}
            action={status || q ? <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={() => { setStatus(""); setDraft(""); }}>{ts("clearFilters")}</Button> : undefined}
          />
        ) : (
          <>
          {/* Phones: one row per link, the amount and what it is for, then its state and date. */}
          <ul className="divide-y divide-border sm:hidden" data-support-redact="">
            {links.map((link) => (
              <li key={link.id} className="flex items-center gap-2 py-2.5 pl-3.5 pr-1.5">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="truncate text-sm">
                    <span className="font-semibold tabular-nums text-foreground">{formatMoney(link.amount_minor, link.currency, { locale })}</span>
                    {linkTitle(link) && <span className="text-muted-foreground"> · {linkTitle(link)}</span>}
                  </p>
                  <LinkItems link={link} />
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <PaymentStatusBadge status={link.status} />
                    <span>{format.dateTime(new Date(link.created_at), { dateStyle: "medium" })}</span>
                  </div>
                </div>
                {rowActions(link)}
              </li>
            ))}
          </ul>
          <div className="hidden sm:block">
          <Table className="[&_td]:px-3.5 [&_td]:py-2.5">
            <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
              <TableRow>
                <TableHead>{t("colDescription")}</TableHead>
                <TableHead>{t("colStatus")}</TableHead>
                <TableHead>{t("colCreated")}</TableHead>
                <TableHead className="text-right">{t("colAmount")}</TableHead>
                <TableHead><span className="sr-only">{t("colActions")}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody data-support-redact="">
              {links.map((link) => {
                const live = LIVE_LINK.has(link.status);
                return (
                  <TableRow key={link.id}>
                    <TableCell className="max-w-[18rem]">
                      <div className="truncate font-medium text-foreground">{linkTitle(link) || t("noDescription")}</div>
                      <LinkItems link={link} />
                      <div className="text-xs text-muted-foreground">
                      {link.conversation_id ? (
                        <AreaLink href={`/inbox?c=${link.conversation_id}`} className="-my-1 inline-flex min-h-6 items-center hover:text-foreground hover:underline">{link.flow_run_id ? t("sourceFlow") : t("sourceConversation")}</AreaLink>
                      ) : link.order_id ? (
                        <Link href={`/commerce/orders/${link.order_id}`} className="-my-1 inline-flex min-h-6 items-center hover:text-foreground hover:underline">{t("sourceOrder")}</Link>
                      ) : (
                        <span className="text-muted-foreground">{t("sourceManual")}</span>
                      )}
                      </div>
                    </TableCell>
                    <TableCell><PaymentStatusBadge status={link.status} /></TableCell>
                    <TableCell className="whitespace-nowrap text-muted-foreground">
                      {format.dateTime(new Date(link.created_at), { dateStyle: "medium" })}
                      {live && link.expires_at && (
                        <span className="block text-xs">{ts("expires", { date: format.dateTime(new Date(link.expires_at), { dateStyle: "medium" }) })}</span>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right font-medium tabular-nums">{formatMoney(link.amount_minor, link.currency, { locale })}</TableCell>
                    <TableCell className="w-px">
                      {rowActions(link)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          </div>
          </>
        )}
      </div>
      {more && !loading && (
        <div className="flex justify-center">
          <Button variant="outline" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("loadMore")}
          </Button>
        </div>
      )}

      <CreatePaymentLinkDialog
        open={createOpen}
        onOpenChange={onCreateOpenChange}
        onCreated={(link) => { setLinks((prev) => [link, ...prev.filter((l) => l.id !== link.id)]); void loadStats(); }}
      />
      {paying && (
        <OfflinePaymentDialog orderId={paying.orderId} currency={paying.currency} dueMinor={paying.due} open
          onOpenChange={(open) => { if (!open) setPaying(null); }}
          onRecorded={() => { setPaying(null); void load(); void loadStats(); }} />
      )}
    </div>
  );
}
