"use client";

/**
 * Purchase orders (store plan Phase 8): the list, a form for a new draft, and one order's lines with
 * its next steps (mark ordered, receive into a location, close, cancel). Admins with the
 * commerce.inventory permission manage; the server enforces it. A receive carries a key made once per
 * filled-in form, so a double click or a retry never adds the stock twice.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, Plus, Trash2, Truck } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { toast } from "sonner";

import { EmptyState } from "@/components/ui/empty-state";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { InlineError } from "@/components/ui/inline-error";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { parseMoneyInput } from "@/lib/format/money-input";
import { formatMoney } from "@/lib/format/money";
import { poReceivable, poTransition } from "@/lib/commerce/stock-rules";
import {
  changePurchaseOrderStatus, createPurchaseOrder, fetchLocations, fetchPurchaseOrder, fetchPurchaseOrders, fetchShopProducts, receivePurchaseOrder,
  type InventoryRow, type PoAction, type PurchaseOrder, type PurchaseOrderSummary, type StockLocation,
} from "./catalogue-api";
import { useCatalogueError } from "./catalogue-admin";
import { variantLabel, VariantPicker } from "./locations-panel";
import { OptionSelect } from "@/components/ui/option-select";
import { PageLoading } from "@/components/ui/page-loading";

type DraftLine = { variant: InventoryRow; qty: string; cost: string };

export function PurchaseOrdersPanel({ canManage, back }: { canManage: boolean; back?: ReactNode }) {
  const t = useTranslations("Commerce.purchaseOrders");
  const locale = useLocale();
  const { formatWith } = useWorkspaceTime();
  const [orders, setOrders] = useState<PurchaseOrderSummary[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [currency, setCurrency] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    const r = await fetchPurchaseOrders();
    setFailed(!r.ok);
    setOrders((prev) => (r.ok ? r.data : prev ?? []));
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    void reload();
    fetchShopProducts({ limit: 1 }).then((r) => { if (r.ok) setCurrency(r.data.currency); });
  }, [reload]);

  const opened = orders?.find((o) => o.id === open);
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {back}
        {canManage && currency && <Button className="ms-auto min-h-11 sm:min-h-9" onClick={() => setCreating(true)}><Plus className="h-4 w-4" /> {t("new")}</Button>}
      </div>
      {canManage && !currency && orders !== null && <p className="text-sm text-muted-foreground">{t("needsCurrency")}</p>}
      {orders === null ? <PageLoading rows={3} /> : failed && orders.length === 0 ? (
        <InlineError message={t("loadError")} onRetry={() => void reload()} />
      ) : orders.length === 0 ? (
        <EmptyState icon={Truck} title={t("empty")} body={t("help")} />
      ) : (
        <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
          {orders.map((o) => (
            <li key={o.id}>
              <button type="button" onClick={() => setOpen(o.id)}
                className="flex min-h-14 w-full items-center gap-4 px-3.5 py-2 text-start text-sm hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground">{o.supplier_name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{[o.reference, formatWith(o.created_at, { dateStyle: "medium" })].filter(Boolean).join(" · ")}</span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums max-sm:hidden">{t("receivedOf", { received: o.units_received, ordered: o.units_ordered })}</span>
                <span className="min-w-28 shrink-0 text-end">
                  <span className="block font-medium text-foreground tabular-nums">{formatMoney(o.total_cost_minor, o.currency, { locale })}</span>
                  <span className="block text-xs text-muted-foreground">{t(`statuses.${o.status}`)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Sheet open={creating && currency !== null} onOpenChange={setCreating}>
        <SheetContent size="lg" className="w-full gap-0">
          <SheetHeader><SheetTitle>{t("new")}</SheetTitle></SheetHeader>
          {currency && <NewOrderForm currency={currency} onCancel={() => setCreating(false)} onCreated={async (id) => { setCreating(false); setOpen(id); await reload(); }} />}
        </SheetContent>
      </Sheet>
      <Sheet open={open !== null} onOpenChange={(o) => { if (!o) setOpen(null); }}>
        <SheetContent size="xl" className="w-full gap-0">
          <SheetHeader>
            <SheetTitle className="break-words">{opened?.supplier_name ?? t("colSupplier")}</SheetTitle>
            {opened && <SheetDescription>{[opened.reference, t(`statuses.${opened.status}`)].filter(Boolean).join(" · ")}</SheetDescription>}
          </SheetHeader>
          {open && <OrderDetail key={open} id={open} canManage={canManage} onChanged={reload} />}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function NewOrderForm({ currency, onCancel, onCreated }: { currency: string; onCancel: () => void; onCreated: (id: string) => Promise<void> }) {
  const t = useTranslations("Commerce.purchaseOrders");
  const errorText = useCatalogueError();
  const [supplier, setSupplier] = useState("");
  const [reference, setReference] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [busy, setBusy] = useState(false);

  const patch = (i: number, change: Partial<DraftLine>) => setLines(lines.map((l, n) => (n === i ? { ...l, ...change } : l)));
  const parsed = lines.map((l) => {
    let cost: number | null = 0;
    try { cost = l.cost.trim() ? parseMoneyInput(l.cost, currency) : 0; } catch { cost = null; }
    return { variant_id: l.variant.variant_id, qty_ordered: /^\d{1,7}$/.test(l.qty.trim()) ? Number(l.qty) : 0, unit_cost_minor: cost };
  });
  const valid = supplier.trim().length > 0 && parsed.length > 0 && parsed.every((l) => l.qty_ordered > 0 && l.unit_cost_minor !== null);

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    const r = await createPurchaseOrder({
      supplier_name: supplier.trim(), reference: reference.trim() || null, note: null,
      lines: parsed.map((l) => ({ ...l, unit_cost_minor: l.unit_cost_minor ?? 0 })),
    });
    setBusy(false);
    if (!r.ok) return void toast.error(errorText(r));
    toast.success(t("created"));
    await onCreated(r.data.id);
  };

  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        <FormRows>
          <FormRow label={t("supplier")} htmlFor="po-supplier">
            <Input id="po-supplier" maxLength={120} value={supplier} className="w-60 max-w-full border-transparent bg-card" onChange={(e) => setSupplier(e.target.value)} />
          </FormRow>
          <FormRow label={t("reference")} htmlFor="po-reference">
            <Input id="po-reference" maxLength={60} value={reference} className="w-60 max-w-full border-transparent bg-card" onChange={(e) => setReference(e.target.value)} />
          </FormRow>
        </FormRows>
        <VariantPicker label={t("addVariant")} onPick={(row) => {
          if (!lines.some((l) => l.variant.variant_id === row.variant_id)) setLines([...lines, { variant: row, qty: "1", cost: "" }]);
        }} />
        {lines.length > 0 && (
          <ul className="divide-y divide-separator rounded-2xl bg-muted/60 px-3">
            {lines.map((l, i) => (
              <li key={l.variant.variant_id} className="flex flex-wrap items-end gap-2 py-2.5">
                <span className="min-w-40 flex-1 self-center text-sm break-words">{variantLabel(l.variant)}</span>
                <div className="w-20 space-y-1"><Label htmlFor={`po-qty-${i}`} className="text-xs">{t("quantity")}</Label><Input id={`po-qty-${i}`} inputMode="numeric" className="border-transparent bg-card" value={l.qty} onChange={(e) => patch(i, { qty: e.target.value })} /></div>
                <div className="w-32 space-y-1"><Label htmlFor={`po-cost-${i}`} className="text-xs">{t("unitCost", { currency })}</Label><Input id={`po-cost-${i}`} inputMode="decimal" className="border-transparent bg-card" placeholder="0" value={l.cost} onChange={(e) => patch(i, { cost: e.target.value })} /></div>
                <Button type="button" size="icon" variant="ghost" aria-label={t("removeLine")} onClick={() => setLines(lines.filter((_, n) => n !== i))}><Trash2 className="h-4 w-4" /></Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" disabled={busy || !valid}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}{t("saveDraft")}</Button>
      </SheetFooter>
    </form>
  );
}

function OrderDetail({ id, canManage, onChanged }: { id: string; canManage: boolean; onChanged: () => Promise<void> }) {
  const t = useTranslations("Commerce.purchaseOrders");
  const locale = useLocale();
  const errorText = useCatalogueError();
  const [order, setOrder] = useState<PurchaseOrder | null>(null);
  const [locations, setLocations] = useState<StockLocation[]>([]);
  const [location, setLocation] = useState("");
  const [qty, setQty] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // One key per filled-in receive form: a retry of the same receipt is a no-op on the server.
  const key = useRef<string>(crypto.randomUUID());

  const show = useCallback((o: PurchaseOrder) => {
    setOrder(o);
    setQty(Object.fromEntries(o.lines.map((l) => [l.id, String(Math.max(l.qty_ordered - l.qty_received, 0))])));
    key.current = crypto.randomUUID();
  }, []);
  useEffect(() => {
    fetchPurchaseOrder(id).then((r) => { if (r.ok) show(r.data); });
    fetchLocations().then((r) => {
      if (!r.ok) return;
      const active = r.data.filter((l) => l.active);
      setLocations(active);
      setLocation(active.find((l) => l.is_default)?.id ?? active[0]?.id ?? "");
    });
  }, [id, show]);

  if (!order) return <div className="px-4"><PageLoading rows={3} /></div>;
  const act = async (action: PoAction) => {
    setBusy(true);
    const r = await changePurchaseOrderStatus(id, action);
    setBusy(false);
    if (!r.ok) return void toast.error(errorText(r));
    show(r.data);
    await onChanged();
  };
  const receiving = order.lines.map((l) => ({ line_id: l.id, quantity: /^\d{1,7}$/.test((qty[l.id] ?? "").trim()) ? Number(qty[l.id]) : 0 })).filter((l) => l.quantity > 0);
  const receive = async () => {
    if (!receiving.length) return;
    setBusy(true);
    const r = await receivePurchaseOrder(id, { request_key: key.current, location_id: location || null, lines: receiving });
    setBusy(false);
    if (!r.ok) return void toast.error(errorText(r));
    toast.success(t("receivedToast"));
    show(r.data);
    await onChanged();
  };
  const canReceive = canManage && poReceivable(order.status);
  const nextActions = (["order", "close", "cancel"] as const).filter((a) => poTransition(order.status, a));

  return (
    <>
    <div className="flex-1 overflow-y-auto px-4 pb-4">
      <div className="overflow-x-auto">
        <Table className="[&_td]:px-3 [&_td]:py-2">
          <TableHeader className="[&_th]:h-9 [&_th]:px-3 [&_th]:text-xs [&_th]:text-muted-foreground">
            <TableRow>
              <TableHead>{t("colItem")}</TableHead>
              <TableHead className="text-right">{t("colOrdered")}</TableHead>
              <TableHead className="text-right">{t("colReceived")}</TableHead>
              <TableHead className="text-right">{t("colUnitCost")}</TableHead>
              {canReceive && <TableHead className="text-right">{t("colReceiveNow")}</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {order.lines.map((l) => (
              <TableRow key={l.id}>
                <TableCell className="max-w-[16rem] truncate">{l.product_name} <span className="font-mono text-xs text-muted-foreground">{l.sku}</span></TableCell>
                <TableCell className="text-right tabular-nums">{l.qty_ordered}</TableCell>
                <TableCell className="text-right tabular-nums">{l.qty_received}</TableCell>
                <TableCell className="text-right tabular-nums">{formatMoney(l.unit_cost_minor, order.currency, { locale })}</TableCell>
                {canReceive && (
                  <TableCell className="text-right">
                    <Input className="ml-auto h-8 w-20 text-right" inputMode="numeric" aria-label={t("colReceiveNow")} disabled={l.qty_received >= l.qty_ordered}
                      value={qty[l.id] ?? ""} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })} />
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
      {canManage && (canReceive || nextActions.length > 0) && (
        <SheetFooter className="flex-wrap items-center gap-2 border-t border-border sm:flex-row sm:justify-end">
          {nextActions.map((a) => (
            <Button key={a} variant={a === "order" ? "default" : "outline"} className={a === "cancel" ? "sm:order-first sm:me-auto" : undefined} disabled={busy} onClick={() => void act(a)}>{t(`actions.${a}`)}</Button>
          ))}
          {canReceive && (
            <>
              {locations.length > 1 && (
                <OptionSelect fit aria-label={t("receiveAt")} value={location} onValueChange={(v) => setLocation(v)} options={locations.map((l) => ({ value: l.id, label: l.name }))} />
              )}
              <Button disabled={busy || !receiving.length} onClick={() => void receive()}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}{t("receive")}</Button>
            </>
          )}
        </SheetFooter>
      )}
    </>
  );
}
