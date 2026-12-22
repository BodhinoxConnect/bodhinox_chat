"use client";

/**
 * A new product or collection without leaving the builder: a small window over the picker, saved through the catalogue's own routes.
 * It stays a draft (not published) unless the owner switches that on, and it is picked at once.
 */
import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { fetchShopProduct, publishShopProduct, saveCollection, saveProductForm } from "@/components/commerce/catalogue-admin/catalogue-api";
import { moneyInput } from "@/components/commerce/catalogue-admin/catalogue-format";
import { authFetch } from "@/lib/auth/client";
import type { PublicProduct } from "@/lib/commerce/public-shop";
import { useBuilder } from "./builder-context";

/** The name of a picked product that is still a draft, or null. The builder only loads live products, so it is asked for. */
export function useDraftName(id: string | null): string | null {
  const [found, setFound] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    let gone = false;
    fetchShopProduct(id).then((res) => { if (!gone && res.ok && res.data.status === "draft") setFound({ id, name: res.data.name }); }).catch(() => {});
    return () => { gone = true; };
  }, [id]);
  return found && found.id === id ? found.name : null;
}

export function CreateDialog({ kind, onMade, onClose }: { kind: "product" | "collection"; onMade: (id: string) => void; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const te = useTranslations("Commerce.catalogue.errors");
  const { view, addProducts, addCollections } = useBuilder();
  const { currency } = view.preview;
  const id = useId();
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noCurrency = kind === "product" && !currency;
  const failed = (message?: string) => { setError(message ?? t("create.failed")); setBusy(false); };

  const makeCollection = async () => {
    const res = await saveCollection(null, { title: name.trim(), kind: "manual", published: live });
    if (!res.ok) return failed(res.error);
    const { id: made, title, slug, published } = res.data;
    addCollections([{ id: made, title, slug, published, productIds: [] }]);
    onMade(made);
  };

  const makeProduct = async () => {
    const minor = moneyInput(price, currency);
    if (minor === null || minor === undefined) return failed(t("create.badPrice"));
    const res = await saveProductForm(null, { name: name.trim(), variants: [{ price_minor: minor }] });
    if (!res.ok) return failed(res.error);
    const { product } = res.data;
    // The product is there from here on: a refused publish leaves it a draft, and says so.
    const published = live ? await publishShopProduct(product.id, product.version) : null;
    if (published && !published.ok) toast.error(published.error ?? t("create.failed"));
    let shown: PublicProduct | undefined;
    if (published?.ok) {
      // By its SKU, which no other product has.
      const found = await authFetch(`/api/commerce/store-site/products?q=${encodeURIComponent(product.variants[0]?.sku ?? product.name)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { products: PublicProduct[] } | null;
      shown = found?.products.find((p) => p.id === product.id);
    }
    if (shown) addProducts([shown]);
    else if (!published?.ok) toast.success(t("create.savedDraft"));
    onMade(product.id);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await (kind === "product" ? makeProduct() : makeCollection());
    } catch {
      failed();
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      {/* Opened from the typing tools too: a click in here must not end the typing. */}
      <DialogContent data-rich-tools>
        <DialogHeader><DialogTitle>{t(kind === "product" ? "create.product" : "create.collection")}</DialogTitle></DialogHeader>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !busy && !noCurrency) void submit(); }}>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-name`}>{t("create.name")}</Label>
            <Input id={`${id}-name`} autoFocus required maxLength={kind === "product" ? 200 : 120} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          {kind === "product" && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-price`}>{currency ? t("create.priceIn", { currency }) : t("create.price")}</Label>
              <Input id={`${id}-price`} required inputMode="decimal" disabled={noCurrency} value={price} onChange={(e) => setPrice(e.target.value)} />
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={`${id}-live`} className="leading-snug">{t("create.live")}</Label>
            <Switch id={`${id}-live`} checked={live} onCheckedChange={setLive} />
          </div>
          {noCurrency && <p role="status" className="text-xs text-muted-foreground">{te("store_not_configured")}</p>}
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t("create.cancel")}</Button>
            <Button type="submit" disabled={busy || noCurrency || !name.trim() || (kind === "product" && !price.trim())}>{busy && <Loader2 className="animate-spin" />}{t("create.save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
