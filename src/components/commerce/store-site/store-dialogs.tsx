"use client";

/**
 * Online store → Store details: the dialogs behind "Address and link" and "Ordering". Each edits its own few
 * fields and saves the shop's settings whole (the API checks the version and every value again). People who
 * may not edit see the same fields, read-only.
 */
import { useMemo, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Copy, Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { encodeQr, qrSvgPath } from "@/lib/qr/encode";
import type { ShopSiteView } from "@/lib/commerce/shop-site";

type Site = ShopSiteView["site"];
/** Saves the settings; false when it failed (the reason was shown). */
export type SaveSite = (site: Site) => Promise<boolean>;
interface SiteDialogProps { view: ShopSiteView; canEdit: boolean; onSave: SaveSite; onClose: () => void }

/** The frame every Store details dialog shares: title, one line of help, the fields, then Cancel and Save (Done for viewers). */
export function DetailsDialog({ title, hint, canEdit, busy, blocked = false, onSave, onClose, children }: {
  title: string; hint: string; canEdit: boolean; busy: boolean; blocked?: boolean; onSave: () => void; onClose: () => void; children: ReactNode;
}) {
  const t = useTranslations("Commerce.storeSite");
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{hint}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          {canEdit ? (
            <>
              <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
              <Button type="button" className="min-h-11 sm:min-h-9" disabled={busy || blocked} onClick={onSave}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
              </Button>
            </>
          ) : <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={onClose}>{t("close")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function useQr(url: string) {
  return useMemo(() => {
    try {
      const modules = encodeQr(url);
      return { path: qrSvgPath(modules), size: modules.length + 8 };
    } catch {
      return null;
    }
  }, [url]);
}

/** The shop's link to copy and its QR code to print. */
function ShareLink({ url }: { url: string }) {
  const t = useTranslations("Commerce.storeSite");
  const qr = useQr(url);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  };
  const download = () => {
    if (!qr) return;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${qr.size} ${qr.size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${qr.path}" fill="#000"/></svg>`;
    const href = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    Object.assign(document.createElement("a"), { href, download: "shop-qr.svg" }).click();
    URL.revokeObjectURL(href);
  };
  return (
    <div className="flex gap-4 rounded-xl border p-3">
      {qr && (
        <svg viewBox={`0 0 ${qr.size} ${qr.size}`} className="size-24 shrink-0 self-center rounded-md border bg-white max-[359px]:hidden sm:size-28" shapeRendering="crispEdges" aria-hidden>
          <rect width="100%" height="100%" fill="#fff" />
          <path d={qr.path} fill="#000" />
        </svg>
      )}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-2.5">
        <p className="break-all text-sm font-medium">{url}</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={copy}><Copy className="size-4" aria-hidden />{t("copyLink")}</Button>
          {qr && <Button type="button" size="sm" variant="outline" onClick={download}><Download className="size-4" aria-hidden />{t("downloadQr")}</Button>}
        </div>
      </div>
    </div>
  );
}

export function AddressDialog({ view, canEdit, onSave, onClose }: SiteDialogProps) {
  const t = useTranslations("Commerce.storeSite");
  const [handle, setHandle] = useState(view.site.handle);
  const [published, setPublished] = useState(view.site.published);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    if (await onSave({ ...view.site, handle, published })) onClose();
    else setBusy(false);
  };
  return (
    <DetailsDialog title={t("rows.address")} hint={t("addressHint")} canEdit={canEdit} busy={busy} onSave={save} onClose={onClose}>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="shop-handle">{t("handle")}</Label>
          <div className="flex items-center gap-1.5 text-sm">
            <span className="shrink-0 text-muted-foreground" aria-hidden>/s/</span>
            <Input id="shop-handle" value={handle} disabled={!canEdit || busy} maxLength={40} autoCapitalize="none" spellCheck={false} aria-describedby="shop-handle-hint"
              onChange={(e) => setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} />
          </div>
          <p id="shop-handle-hint" className="text-xs text-muted-foreground">{t("handleHint")}</p>
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label htmlFor="shop-published">{t("publishSwitch")}</Label>
            <p className="mt-1 text-xs text-muted-foreground">{published ? t("published") : t("hidden")}</p>
          </div>
          <Switch id="shop-published" checked={published} disabled={!canEdit || busy} onCheckedChange={setPublished} />
        </div>
        {view.site.saved && <ShareLink url={view.site.url} />}
        {view.site.saved && <p className="text-xs text-muted-foreground max-sm:hidden">{t("shareHint")}</p>}
      </div>
    </DetailsDialog>
  );
}

export function OrderingDialog({ view, canEdit, onSave, onClose }: SiteDialogProps) {
  const t = useTranslations("Commerce.storeSite");
  const [site, setSite] = useState(view.site);
  const [busy, setBusy] = useState(false);
  const number = view.numbers.find((n) => n.id === site.whatsappConfigId) ?? null;
  const templates = view.otpTemplates.filter((tpl) => !number?.wabaId || !tpl.wabaId || tpl.wabaId === number.wabaId);
  const save = async () => {
    setBusy(true);
    if (await onSave(site)) onClose();
    else setBusy(false);
  };
  return (
    <DetailsDialog title={t("orderingTitle")} hint={t("orderingHint")} canEdit={canEdit} busy={busy} onSave={save} onClose={onClose}>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="shop-number">{t("number")}</Label>
          <OptionSelect fit id="shop-number" className="w-full" disabled={!canEdit || busy} value={site.whatsappConfigId ?? ""}
            onValueChange={(v) => setSite({ ...site, whatsappConfigId: v || null, otpTemplateId: null })}
            options={[
              { value: "", label: t("noNumber") },
              ...view.numbers.map((n) => ({ value: n.id, label: `${n.name ?? n.id.slice(0, 8)}${n.connected ? "" : ` (${t("disconnected")})`}` })),
            ]} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="shop-wa-phone">{t("whatsappPhone")}</Label>
          <Input id="shop-wa-phone" inputMode="tel" disabled={!canEdit || busy || !site.whatsappConfigId} placeholder="919876543210" aria-describedby="shop-wa-phone-hint"
            value={site.whatsappPhone ?? ""} onChange={(e) => setSite({ ...site, whatsappPhone: e.target.value || null })} />
          <p id="shop-wa-phone-hint" className="text-xs text-muted-foreground">{t("whatsappPhoneHint")}</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="shop-otp-template">{t("otpTemplate")}</Label>
          <OptionSelect fit id="shop-otp-template" className="w-full" disabled={!canEdit || busy || !site.whatsappConfigId} value={site.otpTemplateId ?? ""}
            onValueChange={(v) => setSite({ ...site, otpTemplateId: v || null })}
            options={[
              { value: "", label: t("noOtp") },
              ...templates.map((tpl) => ({ value: tpl.id, label: `${tpl.name}${tpl.language ? ` (${tpl.language})` : ""}` })),
            ]} />
          <p className="text-xs text-muted-foreground">{templates.length ? t("otpHint") : t("otpNoneHint")}</p>
        </div>
      </div>
    </DetailsDialog>
  );
}
