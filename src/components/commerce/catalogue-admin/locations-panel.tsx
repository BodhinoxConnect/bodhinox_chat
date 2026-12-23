"use client";

/**
 * Stock locations and transfers (store plan Phase 8). Every location with the units it holds, a form
 * to add one, and a transfer form: pick a variant, see what each location holds, move a quantity.
 * Admins with the commerce.inventory permission manage; the server enforces it. A transfer carries a
 * key made once per filled-in form, so a double click or a retry never moves the stock twice.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { InlineError } from "@/components/ui/inline-error";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import {
  createLocation, fetchInventory, fetchLocations, fetchTransfers, fetchVariantLocations, transferStock, updateLocation,
  type InventoryRow, type LocationQuantity, type StockLocation, type StockTransfer,
} from "./catalogue-api";
import { useCatalogueError } from "./catalogue-admin";
import { OptionSelect } from "@/components/ui/option-select";
import { PageLoading } from "@/components/ui/page-loading";

export const variantLabel = (row: Pick<InventoryRow, "product_name" | "option_values" | "sku">) =>
  [row.product_name, Object.values(row.option_values).join(" / "), row.sku].filter(Boolean).join(" · ");

/** Search tracked variants by name or SKU and pick one. */
export function VariantPicker({ onPick, label }: { onPick: (row: InventoryRow) => void; label: string }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<InventoryRow[]>([]);
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchInventory({ q, limit: 20 }).then((r) => { if (!cancelled) setRows(r.ok ? r.data.items : []); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [q]);
  return (
    <div className="space-y-1">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={label} aria-label={label} className="pl-8" />
      </div>
      <ul className="max-h-48 divide-y divide-separator overflow-y-auto rounded-2xl border border-border text-sm empty:hidden">
        {rows.map((row) => (
          <li key={row.variant_id}>
            <button type="button" className="flex w-full justify-between gap-3 min-h-11 items-center px-3 py-1.5 text-start hover:bg-muted sm:min-h-9" onClick={() => onPick(row)}>
              <span className="wrap-anywhere">{variantLabel(row)}</span>
              <span className="tabular-nums text-muted-foreground">{row.on_hand}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LocationsPanel({ canManage, back }: { canManage: boolean; back?: ReactNode }) {
  const t = useTranslations("Commerce.locations");
  const { formatWith } = useWorkspaceTime();
  const errorText = useCatalogueError();
  const [locations, setLocations] = useState<StockLocation[] | null>(null);
  const [transfers, setTransfers] = useState<StockTransfer[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    const [l, tr] = await Promise.all([fetchLocations(), fetchTransfers()]);
    setFailed(!l.ok);
    setLocations((prev) => (l.ok ? l.data : prev ?? []));
    if (tr.ok) setTransfers(tr.data);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount
    void reload();
  }, [reload]);

  const add = async () => {
    if (!name.trim()) return;
    setBusy(true);
    const r = await createLocation(name.trim());
    setBusy(false);
    if (!r.ok) return void toast.error(errorText(r));
    setName("");
    await reload();
  };
  const toggle = async (location: StockLocation) => {
    const r = await updateLocation(location.id, { active: !location.active });
    if (!r.ok) toast.error(errorText(r));
    await reload();
  };
  const nameOf = (id: string) => locations?.find((l) => l.id === id)?.name ?? "";

  const active = locations?.filter((l) => l.active) ?? [];
  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        {back}
        {canManage && active.length > 1 && <Button className="ms-auto min-h-11 sm:min-h-9" onClick={() => setMoving(true)}>{t("transferTitle")}</Button>}
      </div>
      {locations === null ? <PageLoading rows={3} /> : failed && locations.length === 0 ? (
        <InlineError message={t("loadError")} onRetry={() => void reload()} />
      ) : (
        <>
          <div className="space-y-2">
            <ul className="divide-y divide-separator rounded-2xl border border-border bg-card text-sm">
              {locations.map((l) => (
                <li key={l.id} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-1.5">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{l.name}</span>
                    {l.is_default && <span className="block text-xs text-muted-foreground">{t("default")}</span>}
                  </span>
                  <span className="text-muted-foreground tabular-nums">{t("units", { count: l.units })}</span>
                  {canManage && !l.is_default
                    ? <Switch checked={l.active} aria-label={l.active ? `${t("turnOff")}: ${l.name}` : `${t("turnOn")}: ${l.name}`} onCheckedChange={() => void toggle(l)} />
                    : !l.active && <span className="text-xs text-muted-foreground">{t("inactive")}</span>}
                </li>
              ))}
              {canManage && (
                <li className="px-3.5 py-2">
                  <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
                    <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t("newName")} aria-label={t("newName")} className="min-w-0 flex-1" />
                    <Button type="submit" variant="outline" disabled={busy || !name.trim()}>{t("add")}</Button>
                  </form>
                </li>
              )}
            </ul>
            <p className="max-w-2xl px-1 text-xs text-muted-foreground">{t("help")}</p>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">{t("recent")}</h3>
            {transfers.length === 0 ? <p className="text-sm text-muted-foreground">{t("noTransfers")}</p> : (
              <ul className="divide-y divide-separator rounded-2xl border border-border bg-card text-sm">
                {transfers.map((tr) => (
                  <li key={tr.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-3.5 py-2">
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{tr.product_name}</span>
                      <span className="block truncate text-xs text-muted-foreground">{t("moved", { quantity: tr.quantity, from: nameOf(tr.from_location_id), to: nameOf(tr.to_location_id) })}</span>
                    </span>
                    <span className="text-xs text-muted-foreground">{formatWith(tr.created_at, { dateStyle: "medium", timeStyle: "short" })}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      <Sheet open={moving} onOpenChange={setMoving}>
        <SheetContent size="md" className="w-full gap-0">
          <SheetHeader><SheetTitle>{t("transferTitle")}</SheetTitle></SheetHeader>
          {active.length > 1 && <TransferForm locations={active} onCancel={() => setMoving(false)} onDone={async () => { setMoving(false); await reload(); }} />}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function TransferForm({ locations, onCancel, onDone }: { locations: StockLocation[]; onCancel: () => void; onDone: () => Promise<void> }) {
  const t = useTranslations("Commerce.locations");
  const errorText = useCatalogueError();
  const [variant, setVariant] = useState<InventoryRow | null>(null);
  const [held, setHeld] = useState<LocationQuantity[]>([]);
  const [from, setFrom] = useState(locations[0].id);
  const [to, setTo] = useState(locations[1].id);
  const [quantity, setQuantity] = useState("");
  const [busy, setBusy] = useState(false);
  // One key per filled-in form: a retry of the same transfer is a no-op on the server.
  const key = useRef<string>(crypto.randomUUID());
  const fresh = () => { key.current = crypto.randomUUID(); };

  const loadHeld = useCallback(async (variantId: string) => {
    const r = await fetchVariantLocations(variantId);
    setHeld(r.ok ? r.data : []);
  }, []);
  const qty = Number(quantity);
  const valid = variant !== null && from !== to && /^\d{1,7}$/.test(quantity.trim()) && qty > 0;

  const submit = async () => {
    if (!variant || !valid) return;
    setBusy(true);
    const r = await transferStock({ client_key: key.current, from_location_id: from, to_location_id: to, variant_id: variant.variant_id, quantity: qty });
    setBusy(false);
    if (!r.ok) return void toast.error(errorText(r));
    toast.success(t("transferred"));
    await onDone();
  };

  const places = locations.map((l) => ({ value: l.id, label: l.name }));
  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        {variant ? (
          <div className="flex items-center justify-between gap-2 rounded-2xl bg-muted/60 px-3 py-2 text-sm">
            <span className="min-w-0">
              <span className="block font-medium break-words">{variantLabel(variant)}</span>
              <span className="block text-xs text-muted-foreground">{held.filter((h) => h.quantity > 0 || h.is_default).map((h) => `${h.name}: ${h.quantity}`).join(" · ")}</span>
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setVariant(null); setHeld([]); fresh(); }}>{t("change")}</Button>
          </div>
        ) : (
          <VariantPicker label={t("pickVariant")} onPick={(row) => { setVariant(row); fresh(); void loadHeld(row.variant_id); }} />
        )}
        <FormRows>
          <FormRow label={t("from")}>
            <OptionSelect fit aria-label={t("from")} value={from} onValueChange={(v) => { setFrom(v); fresh(); }} options={places} />
          </FormRow>
          <FormRow label={t("to")}>
            <OptionSelect fit aria-label={t("to")} value={to} onValueChange={(v) => { setTo(v); fresh(); }} options={places} />
          </FormRow>
          <FormRow label={t("quantity")} htmlFor="tr-qty">
            <Input id="tr-qty" inputMode="numeric" value={quantity} className="w-28 border-transparent bg-card text-right tabular-nums" onChange={(e) => { setQuantity(e.target.value); fresh(); }} />
          </FormRow>
        </FormRows>
      </div>
      <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" disabled={busy || !valid}>{busy && <Loader2 className="h-4 w-4 animate-spin" />}{t("transfer")}</Button>
      </SheetFooter>
    </form>
  );
}
