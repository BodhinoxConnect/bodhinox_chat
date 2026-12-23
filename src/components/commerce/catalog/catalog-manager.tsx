"use client";

/**
 * The page title with "Connect catalogue", then one card per linked catalogue: its number, product
 * count, last sync and switches. Every member sees them;
 * connecting, switching, syncing and unlinking are for admins (the API and
 * RLS enforce the same rule).
 */

import { useCallback, useEffect, useState } from "react";
import { Loader2, MoreHorizontal, Plus, RefreshCw, Store, Unlink } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { GatedButton } from "@/components/ui/gated-button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { OptionSelect } from "@/components/ui/option-select";
import { PageHeader } from "@/components/ui/page-header";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { authFetch } from "@/lib/auth/client";
import {
  connectCatalog,
  deleteCatalog,
  fetchCatalogs,
  fetchMetaCatalogs,
  syncCatalog,
  updateCatalog,
  type CatalogPublic,
  type MetaCatalogChoice,
} from "./catalog-api";
import { PageLoading } from "@/components/ui/page-loading";
import { EmptyState } from "@/components/ui/empty-state";

interface NumberOption {
  id: string;
  display_name: string | null;
  phone_number_id: string;
  removed?: boolean;
}

const SYNC_ERRORS = ["number_unavailable", "token", "not_found", "unavailable", "too_many_products"];

export function CatalogManager({ canManage, onChanged }: { canManage: boolean; onChanged: (catalogs: CatalogPublic[]) => void }) {
  const t = useTranslations("Commerce.catalog.manager");
  const tPage = useTranslations("Commerce.catalog.products");
  const tConnect = useTranslations("Commerce.catalog.connect");
  const tGate = useTranslations("GatedButton");
  const format = useFormatter();
  const [catalogs, setCatalogs] = useState<CatalogPublic[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [unlinking, setUnlinking] = useState<CatalogPublic | null>(null);

  const reload = useCallback(async () => {
    try {
      setCatalogs(await fetchCatalogs());
    } catch {
      setCatalogs((prev) => prev ?? []);
      toast.error(t("loadError"));
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The products filter lists the same catalogues.
  useEffect(() => {
    if (catalogs) onChanged(catalogs);
  }, [catalogs, onChanged]);

  // A sync runs in the background: re-read the cards a few times until this catalogue reports a newer sync.
  const followSync = useCallback((id: string, before: string | null) => {
    let tries = 0;
    const tick = async () => {
      tries += 1;
      const fresh = await fetchCatalogs().catch(() => null);
      if (fresh) setCatalogs(fresh);
      const row = fresh?.find((c) => c.id === id);
      if ((!row || row.last_synced_at === before || !row.last_synced_at) && tries < 10) setTimeout(() => void tick(), 4000);
    };
    setTimeout(() => void tick(), 3000);
  }, []);

  const replace = (row: CatalogPublic) => {
    setCatalogs((prev) => ((prev ?? []).some((c) => c.id === row.id) ? (prev ?? []).map((c) => (c.id === row.id ? row : c)) : [...(prev ?? []), row]));
  };

  async function toggle(catalog: CatalogPublic, field: "is_cart_enabled" | "is_catalog_visible", value: boolean) {
    setBusy(catalog.id);
    try {
      const res = await updateCatalog(catalog.id, { [field]: value });
      if (!res.ok) throw new Error(res.error);
      replace(res.data);
      toast.success(t("settingsSaved"));
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t("settingsError"));
    } finally {
      setBusy(null);
    }
  }

  async function sync(catalog: CatalogPublic) {
    setBusy(catalog.id);
    try {
      const res = await syncCatalog(catalog.id);
      if (!res.ok) throw new Error(res.error);
      toast.success(t("syncQueued"));
      followSync(catalog.id, catalog.last_synced_at);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t("syncError"));
    } finally {
      setBusy(null);
    }
  }

  async function confirmUnlink() {
    if (!unlinking) return;
    const target = unlinking;
    setBusy(target.id);
    try {
      const res = await deleteCatalog(target.id);
      if (!res.ok) throw new Error(res.error);
      setCatalogs((prev) => (prev ?? []).filter((c) => c.id !== target.id));
      setUnlinking(null);
      toast.success(t("unlinked"));
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t("unlinkError"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="space-y-4" aria-label={t("title")}>
      <PageHeader
        className="mb-0"
        title={tPage("title")}
        subtitle={tPage("description")}
        moreActions={[{ label: t("refresh"), icon: RefreshCw, onSelect: () => void reload() }]}
        primaryAction={(
          <GatedButton canAct={canManage} gateReason={tGate("reasons.manageCatalogs")} onClick={() => setConnectOpen(true)}>
            <Plus className="h-4 w-4" />
            {t("connect")}
          </GatedButton>
        )}
      />

      {catalogs === null ? (
        <PageLoading rows={3} />
      ) : catalogs.length === 0 ? (
        <EmptyState icon={Store} title={t("emptyTitle")} body={t("emptyDesc")} />
      ) : (
        <ul className="space-y-3">
          {catalogs.map((catalog) => (
            <li key={catalog.id} className="rounded-xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="min-w-48 flex-1">
                  <p className="truncate font-medium text-foreground">{catalog.name || catalog.catalog_id}</p>
                  <p className="text-xs text-muted-foreground">
                    {[
                      catalog.number_label ? t("onNumber", { number: catalog.number_label }) : t("noNumber"),
                      t("productCount", { count: catalog.product_count }),
                      catalog.last_synced_at
                        ? t("lastSynced", { when: format.dateTime(new Date(catalog.last_synced_at), { dateStyle: "medium", timeStyle: "short" }) })
                        : t("neverSynced"),
                    ].join(" · ")}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <GatedButton size="sm" variant="outline" canAct={canManage} gateReason={tGate("reasons.manageCatalogs")}
                    disabled={busy === catalog.id} onClick={() => void sync(catalog)}>
                    {busy === catalog.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    {t("syncNow")}
                  </GatedButton>
                  {canManage && (
                    <DropdownMenu>
                      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("actions", { name: catalog.name || catalog.catalog_id })} disabled={busy === catalog.id} />}>
                        <MoreHorizontal className="h-4 w-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem variant="destructive" onClick={() => setUnlinking(catalog)}>
                          <Unlink className="h-4 w-4" />
                          {t("unlink")}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              </div>
              {catalog.sync_error && (
                <p role="status" className="mt-2 text-xs text-destructive">
                  {SYNC_ERRORS.includes(catalog.sync_error) ? t(`syncErrors.${catalog.sync_error}`) : t("syncErrors.unavailable")}
                </p>
              )}
              <FormRows className="mt-3">
                <FormRow label={tConnect("cart")} htmlFor={`cart-${catalog.id}`}>
                  <Switch id={`cart-${catalog.id}`} checked={catalog.is_cart_enabled} disabled={!canManage || busy === catalog.id}
                    onCheckedChange={(checked) => void toggle(catalog, "is_cart_enabled", checked)} />
                </FormRow>
                <FormRow label={tConnect("visible")} htmlFor={`visible-${catalog.id}`}>
                  <Switch id={`visible-${catalog.id}`} checked={catalog.is_catalog_visible} disabled={!canManage || busy === catalog.id}
                    onCheckedChange={(checked) => void toggle(catalog, "is_catalog_visible", checked)} />
                </FormRow>
              </FormRows>
            </li>
          ))}
        </ul>
      )}

      <ConnectCatalogDialog open={connectOpen} onOpenChange={setConnectOpen} onConnected={(row) => { replace(row); setConnectOpen(false); followSync(row.id, row.last_synced_at); }} />

      <Dialog open={unlinking !== null} onOpenChange={(open) => !open && setUnlinking(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("unlinkTitle")}</DialogTitle>
            <DialogDescription>{t("unlinkDesc", { name: unlinking?.name || unlinking?.catalog_id || "" })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUnlinking(null)} disabled={busy !== null}>{t("cancel")}</Button>
            <Button variant="destructive" onClick={() => void confirmUnlink()} disabled={busy !== null}>
              {busy !== null && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("unlinkConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function ConnectCatalogDialog({ open, onOpenChange, onConnected }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConnected: (row: CatalogPublic) => void;
}) {
  const t = useTranslations("Commerce.catalog.connect");
  const [numbers, setNumbers] = useState<NumberOption[] | null>(null);
  const [numberId, setNumberId] = useState("");
  const [choices, setChoices] = useState<MetaCatalogChoice[] | null>(null);
  const [choicesError, setChoicesError] = useState<string | null>(null);
  const [catalogId, setCatalogId] = useState("");
  const [cart, setCart] = useState(true);
  const [visible, setVisible] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setNumberId("");
    setCatalogId("");
    setChoices(null);
    setError(null);
    let cancelled = false;
    authFetch("/api/whatsapp/numbers?connected=1", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { numbers?: NumberOption[] }).numbers ?? [] : []))
      .catch(() => [] as NumberOption[])
      .then((rows) => !cancelled && setNumbers(rows.filter((n) => !n.removed)));
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!numberId) return;
    let cancelled = false;
    setChoices(null);
    setChoicesError(null);
    setCatalogId("");
    fetchMetaCatalogs(numberId).then((res) => {
      if (cancelled) return;
      if (res.ok) setChoices(res.data);
      else {
        setChoices([]);
        setChoicesError(res.error ?? t("loadError"));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [numberId, t]);

  async function submit() {
    if (!numberId || !catalogId || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await connectCatalog({ whatsapp_config_id: numberId, catalog_id: catalogId, is_cart_enabled: cart, is_catalog_visible: visible });
      if (!res.ok) {
        setError(res.error ?? t("error"));
        return;
      }
      // Meta did not confirm the cart / catalogue button: the link is saved with both off, switch them on from the card.
      if ((res.data as { settings_applied?: boolean }).settings_applied === false) toast.warning(t("connectedSettingsPending"));
      else toast.success(t("connected"));
      onConnected(res.data);
    } catch {
      setError(t("error"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
          <FormRows>
            <FormRow label={t("number")} htmlFor="catalog-connect-number">
              <OptionSelect fit
                id="catalog-connect-number"
                value={numberId}
                onValueChange={setNumberId}
                disabled={numbers === null}
                placeholder={numbers === null ? t("loading") : numbers.length ? t("pickNumber") : t("noNumbers")}
                options={(numbers ?? []).map((n) => ({ value: n.id, label: n.display_name || n.phone_number_id }))}
              />
            </FormRow>
            {numberId && !(choices?.length === 0) && (
              <FormRow label={t("catalog")} htmlFor="catalog-connect-catalog">
                <OptionSelect fit
                  id="catalog-connect-catalog"
                  value={catalogId}
                  onValueChange={setCatalogId}
                  disabled={choices === null}
                  placeholder={choices === null ? t("loading") : t("pickCatalog")}
                  options={(choices ?? []).map((c) => ({ value: c.id, label: c.linked ? t("linkedOption", { name: c.name || c.id }) : c.name || c.id }))}
                />
              </FormRow>
            )}
          </FormRows>
          {numberId && choices?.length === 0 && (
            choicesError ? <p role="alert" className="text-xs text-destructive">{choicesError}</p>
              : <p role="status" className="text-xs text-muted-foreground">{t("noCatalogs")}</p>
          )}
          <FormRows>
            <FormRow label={t("cart")} htmlFor="catalog-connect-cart">
              <Switch id="catalog-connect-cart" checked={cart} onCheckedChange={setCart} />
            </FormRow>
            <FormRow label={t("visible")} htmlFor="catalog-connect-visible">
              <Switch id="catalog-connect-visible" checked={visible} onCheckedChange={setVisible} />
            </FormRow>
          </FormRows>
          <p className="text-xs text-muted-foreground">{t("help")}</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>{t("cancel")}</Button>
          <Button onClick={() => void submit()} disabled={!numberId || !catalogId || saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("submit")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
