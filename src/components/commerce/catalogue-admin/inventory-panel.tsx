"use client";

/**
 * Inventory: tracked variants with on hand, reserved for open orders and
 * available, lowest first; the stock ledger; and the adjust dialog (admins
 * with the commerce.inventory permission; the server enforces it). The dialog
 * sends the on-hand count it showed, so a retry or a sale in between is
 * refused (stock_changed) instead of applied twice.
 */

import { useCallback, useEffect, useState } from "react";
import { History, Loader2, Package, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Input } from "@/components/ui/input";
import { InlineError } from "@/components/ui/inline-error";
import { EmptyState } from "@/components/ui/empty-state";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { OptionSelect } from "@/components/ui/option-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  adjustInventory, fetchInventory, fetchMovements,
  type AdjustKind, type InventoryFilter, type InventoryRow, type MovementRow,
} from "./catalogue-api";
import { useCatalogueError } from "./catalogue-admin";
import { PageLoading } from "@/components/ui/page-loading";

export interface AdjustTarget {
  variantId: string;
  label: string;
  onHand: number;
  reserved: number;
}

const optionsText = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(", ");

export function InventoryPanel({ canManage }: { canManage: boolean }) {
  const t = useTranslations("Commerce.inventory");
  const errorText = useCatalogueError();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<InventoryFilter | "">("");
  const [data, setData] = useState<{ items: InventoryRow[]; total: number } | null>(null);
  const [adjusting, setAdjusting] = useState<AdjustTarget | null>(null);
  const [history, setHistory] = useState<{ variantId?: string; label?: string } | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchInventory({ q, filter: filter || undefined, limit: 100 }).then((r) => {
        if (cancelled) return;
        setData(r.ok ? r.data : { items: [], total: 0 });
        if (!r.ok) toast.error(errorText(r));
      });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [q, filter, reload, errorText]);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-36 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("search")} aria-label={t("search")} className="pl-8" />
        </div>
        <SegmentedControl
          aria-label={t("filterLabel")}
          value={filter}
          onValueChange={(v) => setFilter(v as InventoryFilter | "")}
          options={[
            { value: "", label: t("filter.all") },
            { value: "low", label: t("filter.low") },
            { value: "out", label: t("filter.out") },
          ]}
        />
        <Button variant="ghost" className="ms-auto min-h-11 sm:min-h-9" onClick={() => setHistory({})}><History className="h-4 w-4" /> {t("movements.title")}</Button>
      </div>
      {data === null ? (
        <PageLoading rows={3} />
      ) : data.items.length === 0 ? (
        <EmptyState icon={Package} title={t("empty")} />
      ) : (
        <>
        {/* Phones: one row per variant, the name, then what is available and its state. */}
        <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card sm:hidden">
          {data.items.map((row) => {
            const label = [row.product_name, optionsText(row.option_values)].filter(Boolean).join(" · ");
            return (
              <li key={row.variant_id} className="space-y-2 px-3.5 py-3">
                <p className="wrap-anywhere text-sm font-medium text-foreground" title={label}>{label}</p>
                <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  <span className="tabular-nums">{t("colAvailable")} <b className="font-semibold text-foreground">{row.available}</b></span>
                  {row.low && <span className={row.available === 0 ? "text-xs font-medium text-destructive" : "text-xs font-medium text-amber-700 dark:text-amber-300"}>{row.available === 0 ? t("out") : t("low")}</span>}
                  <span className="ml-auto flex items-center gap-1">
                    <Button size="sm" variant="ghost" className="min-h-11" onClick={() => setHistory({ variantId: row.variant_id, label })}>{t("history")}</Button>
                    {canManage && (
                      <Button size="sm" variant="outline" className="min-h-11" onClick={() =>
                        setAdjusting({ variantId: row.variant_id, label, onHand: row.on_hand, reserved: row.reserved })}>
                        {t("adjust")}
                      </Button>
                    )}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
        <div className="hidden overflow-x-auto rounded-2xl border border-border bg-card sm:block">
          <Table className="[&_td]:px-3.5 [&_td]:py-2.5">
            <TableHeader className="bg-muted [&_th]:h-9 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th]:text-muted-foreground">
              <TableRow>
                <TableHead>{t("colProduct")}</TableHead>
                <TableHead className="text-right">{t("colOnHand")}</TableHead>
                <TableHead className="text-right">{t("colReserved")}</TableHead>
                <TableHead className="text-right">{t("colAvailable")}</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map((row) => {
                const label = [row.product_name, optionsText(row.option_values)].filter(Boolean).join(" · ");
                return (
                  <TableRow key={row.variant_id}>
                    <TableCell className="max-w-[18rem]">
                      <span className="block whitespace-normal wrap-anywhere font-medium text-foreground" title={label}>{label}</span>
                      <span className="block truncate text-xs text-muted-foreground">{row.sku}</span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{row.on_hand}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.reserved}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      <span className={row.low ? (row.available === 0 ? "font-medium text-destructive" : "font-medium text-amber-700 dark:text-amber-300") : undefined}>
                        {row.low && <span className="me-2 text-xs">{row.available === 0 ? t("out") : t("low")}</span>}{row.available}
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right">
                      <Button size="sm" variant="ghost" onClick={() => setHistory({ variantId: row.variant_id, label })}>{t("history")}</Button>
                      {canManage && (
                        <Button size="sm" variant="outline" onClick={() =>
                          setAdjusting({ variantId: row.variant_id, label, onHand: row.on_hand, reserved: row.reserved })}>
                          {t("adjust")}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        </>
      )}
      <Sheet open={history !== null} onOpenChange={(open) => { if (!open) setHistory(null); }}>
        <SheetContent size="lg" className="w-full gap-0">
          <SheetHeader>
            <SheetTitle>{t("movements.title")}</SheetTitle>
            {history?.label && <SheetDescription>{history.label}</SheetDescription>}
          </SheetHeader>
          {history && <div className="flex-1 overflow-y-auto px-4 pb-4"><MovementsList variantId={history.variantId} /></div>}
        </SheetContent>
      </Sheet>
      <AdjustStockDialog target={adjusting} onClose={() => setAdjusting(null)} onDone={() => { setAdjusting(null); setReload((n) => n + 1); }} />
    </section>
  );
}

/** The stock ledger, newest first: every variant's changes, or one variant's. */
export function MovementsList({ variantId, label }: { variantId?: string; label?: string }) {
  const t = useTranslations("Commerce.inventory.movements");
  const { formatWith } = useWorkspaceTime();
  const [rows, setRows] = useState<MovementRow[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (before: string | null) => {
    const r = await fetchMovements({ variantId, before });
    setFailed(!r.ok);
    if (!r.ok) return;
    setRows((prev) => (before ? [...(prev ?? []), ...r.data.movements] : r.data.movements));
    setNext(r.data.next);
  }, [variantId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    void load(null);
  }, [load]);

  return (
    <div>
      {label && <h4 className="text-xs font-medium text-muted-foreground">{label}</h4>}
      {failed && <InlineError onRetry={() => void load(rows === null ? null : next)} />}
      {rows === null ? !failed && <PageLoading rows={4} /> : rows.length === 0 ? <EmptyState icon={History} title={t("empty")} /> : (
        <ul className="divide-y divide-separator text-sm">
          {rows.map((m) => (
            <li key={m.id} className="flex items-start justify-between gap-4 py-2.5">
              <span className="min-w-0">
                {!variantId && <span className="block truncate font-medium text-foreground">{m.product_name}</span>}
                <span className={variantId ? "block font-medium text-foreground" : "block text-muted-foreground"}>{t(`kinds.${m.kind}`)}{m.reason ? `: ${m.reason}` : ""}</span>
                <span className="block text-xs text-muted-foreground">
                  {[variantId ? null : m.sku, formatWith(m.created_at, { dateStyle: "medium", timeStyle: "short" }), m.actor_user_id ? m.actor_name ?? t("staff") : t("system")].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className="shrink-0 text-end tabular-nums">
                <span className="block font-medium text-foreground">{m.quantity > 0 ? `+${m.quantity}` : m.quantity}</span>
                <span className="block text-xs text-muted-foreground">{t("after", { onHand: m.on_hand_after, reserved: m.reserved_after })}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {next && <Button variant="ghost" className="mt-2 w-full" onClick={() => void load(next)}>{t("more")}</Button>}
    </div>
  );
}

export function AdjustStockDialog({ target, onClose, onDone }: { target: AdjustTarget | null; onClose: () => void; onDone: () => void }) {
  const t = useTranslations("Commerce.inventory.adjustDialog");
  const errorText = useCatalogueError();
  const [kind, setKind] = useState<AdjustKind>("receipt");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new target starts an empty form
    setKind("receipt"); setAmount(""); setReason("");
  }, [target]);

  const quantity = Number(amount);
  const valid = /^-?\d{1,7}$/.test(amount.trim()) && quantity !== 0 && (kind === "adjustment" || quantity > 0) && (kind !== "write_off" || reason.trim().length > 0);
  // Receipts add and write-offs remove the typed count; an adjustment is signed.
  const delta = kind === "write_off" ? -Math.abs(quantity) : kind === "receipt" ? Math.abs(quantity) : quantity;

  const submit = async () => {
    if (!target || !valid) return;
    setBusy(true);
    const r = await adjustInventory(target.variantId, { kind, delta, expected_on_hand: target.onHand, reason: reason.trim() || null });
    setBusy(false);
    if (!r.ok) {
      toast.error(errorText(r));
      if (r.code === "stock_changed") onDone();
      return;
    }
    toast.success(t("done", { onHand: r.data.onHand }));
    onDone();
  };

  return (
    <Sheet open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{target ? `${target.label} · ${t("current", { onHand: target.onHand, reserved: target.reserved })}` : ""}</SheetDescription>
        </SheetHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <div className="flex-1 space-y-3 overflow-y-auto px-4 pb-4">
          <FormRows>
            <FormRow label={t("kind")}>
              <OptionSelect fit aria-label={t("kind")} value={kind} onValueChange={(v) => setKind(v as AdjustKind)}
                options={(["receipt", "write_off", "adjustment"] as const).map((k) => ({ value: k, label: t(`kinds.${k}`) }))} />
            </FormRow>
            <FormRow label={t("quantity")} help={t(`hints.${kind}`)} htmlFor="adjust-qty">
              <Input id="adjust-qty" inputMode="numeric" value={amount} className="w-28 border-transparent bg-card text-right tabular-nums" onChange={(e) => setAmount(e.target.value)} />
            </FormRow>
            <FormRow label={kind === "write_off" ? t("reasonRequired") : t("reason")} htmlFor="adjust-reason">
              <Input id="adjust-reason" maxLength={200} value={reason} className="w-56 max-w-full border-transparent bg-card" onChange={(e) => setReason(e.target.value)} />
            </FormRow>
          </FormRows>
          </div>
          <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={onClose}>{t("cancel")}</Button>
            <Button type="submit" disabled={busy || !valid}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}{t("submit")}</Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
