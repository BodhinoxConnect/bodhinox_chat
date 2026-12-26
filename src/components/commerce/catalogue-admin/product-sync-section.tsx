"use client";

/**
 * Keep the products of one connected store in sync (backlog 333), inside the import sheet. Shown only while PRODUCT_SYNC_ENABLED is on
 * (the status then has `sync`). Nothing changes until "Turn on" or "Save". A WooCommerce key is sent only with the ticked agreement to
 * keep it, and never comes back from the server.
 */
import { useId, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import type { ProductSyncView } from "@/lib/commerce/catalogue/product-sync";
import { saveProductSyncSettings, type PlatformStatus } from "./catalogue-api";
import { useCatalogueError } from "./catalogue-admin";
import { ImportProblems } from "./import-problems";

type Store = { platform: "shopify" } | { platform: "woocommerce"; store_id: string };

export function ProductSyncSection({ store, view, checkoutOn, canTurnOn = true, onSaved }: {
  store: Store;
  /** Missing until the sync of this store was turned on once. */
  view: ProductSyncView | undefined;
  checkoutOn: boolean;
  canTurnOn?: boolean;
  onSaved: (status: PlatformStatus) => void;
}) {
  const t = useTranslations("Commerce.catalogue.sync");
  const tp = useTranslations("Commerce.catalogue.platform");
  const errorText = useCatalogueError();
  const { formatDate } = useWorkspaceTime();
  const id = useId();
  const [mode, setMode] = useState<"prices" | "everything">(view?.mode ?? "prices");
  // Stock from the store and sales in our own checkout do not know of each other, so then it is a choice to make, not the default.
  const [stock, setStock] = useState(view?.stock ?? !checkoutOn);
  const [key, setKey] = useState("");
  const [secret, setSecret] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const state = view?.status ?? "off";
  const woo = store.platform === "woocommerce";
  const newKey = !!key.trim() || !!secret.trim();
  const keyReady = !woo || (newKey ? !!key.trim() && !!secret.trim() && agreed : !!view?.has_key);
  const changed = newKey || mode !== view?.mode || stock !== view?.stock;

  async function save(on: boolean) {
    setBusy(true); setError(null);
    const r = await saveProductSyncSettings(!on ? { ...store, on: false } : {
      ...store, on: true, mode, stock,
      ...(newKey ? { consumer_key: key.trim(), consumer_secret: secret.trim(), keep_key: agreed } : {}),
    });
    setBusy(false);
    if (!r.ok) { setError(errorText(r)); return; }
    setKey(""); setSecret(""); setAgreed(false);
    toast.success(t("saved"));
    onSaved(r.data);
  }

  return (
    <div className="space-y-3 rounded-xl bg-card p-3" role="group" aria-labelledby={`${id}-title`}>
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <h4 id={`${id}-title`} className="text-sm font-medium">{t("title")}</h4>
          <span className="text-xs text-muted-foreground">{t(state)}</span>
        </div>
        <p className="text-xs text-muted-foreground">{t("help")}</p>
      </div>
      {error && <p role="alert" className="rounded-lg bg-destructive/10 p-2 text-sm text-destructive">{error}</p>}
      {state === "paused" && view?.pause_code && (
        <p role="alert" className="text-xs text-destructive">
          {tp.has(`jobErrors.${view.pause_code}`) ? tp(`jobErrors.${view.pause_code}`) : tp("jobErrors.import_failed")}
        </p>
      )}
      {state !== "off" && view?.reconnect && (
        <p className="text-sm"><Link href="/settings?tab=integrations" className="font-medium text-primary hover:underline">{t("reconnect")}</Link></p>
      )}

      <div className="space-y-1.5">
        <Label htmlFor={`${id}-mode`}>{t("mode")}</Label>
        <OptionSelect fit id={`${id}-mode`} value={mode} onValueChange={(v) => setMode(v === "everything" ? v : "prices")} className="w-full"
          options={[{ value: "prices", label: t("modePrices") }, { value: "everything", label: t("modeEverything") }]} />
        <p className="text-xs text-muted-foreground">{t(mode === "prices" ? "pricesHelp" : "everythingHelp")}</p>
      </div>

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <Label htmlFor={`${id}-stock`}>{t("stock")}</Label>
          <p id={`${id}-stock-help`} className="text-xs text-muted-foreground">{t("stockHelp")}{checkoutOn && <> {t("stockWarning")}</>}</p>
        </div>
        <Switch id={`${id}-stock`} aria-describedby={`${id}-stock-help`} checked={stock} onCheckedChange={setStock} />
      </div>

      {woo && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{t(view?.has_key ? "keyStored" : "keyHelp")}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-key`}>{tp("consumerKey")}</Label>
              <Input id={`${id}-key`} value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder="ck_…" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-secret`}>{tp("consumerSecret")}</Label>
              <Input id={`${id}-secret`} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" spellCheck={false} placeholder="cs_…" />
            </div>
          </div>
          {(newKey || !view?.has_key) && (
            <div className="flex items-start gap-2">
              <Checkbox id={`${id}-keep`} checked={agreed} onCheckedChange={(v) => setAgreed(v === true)} className="mt-0.5" />
              <Label htmlFor={`${id}-keep`} className="text-xs leading-normal font-normal">{t("keepKey")}</Label>
            </div>
          )}
        </div>
      )}

      {state !== "off" && view && (
        <div className="space-y-2">
          {(view.last_run || state === "on") && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {!view.last_run ? t("never")
                : view.last_run.status === "queued" || view.last_run.status === "running" ? tp(`job.${view.last_run.status}`)
                : t("lastRun", { when: formatDate(view.last_run.at), created: view.last_run.created_count, updated: view.last_run.updated_count, problems: view.last_run.error_count })}
            </p>
          )}
          {state === "on" && view.last_run?.error_code && (
            <p className="text-xs text-muted-foreground">
              {tp.has(`jobErrors.${view.last_run.error_code}`) ? tp(`jobErrors.${view.last_run.error_code}`) : tp("jobErrors.import_failed")}
            </p>
          )}
          <ImportProblems errors={view.last_run?.errors ?? []} />
          {(["gone", "options"] as const).map((kind) => {
            const list = view.notes.filter((n) => n.kind === kind);
            return list.length > 0 && (
              <div key={kind} className="text-xs">
                <p className="font-medium">{t(kind)}</p>
                <ul className="list-disc ps-4">
                  {list.map((n) => <li key={n.product_id}><Link href={`/commerce/catalogue/${n.product_id}`} className="break-words text-primary hover:underline">{n.name}</Link></li>)}
                </ul>
              </div>
            );
          })}
          <p className="text-xs text-muted-foreground">{t("whatsapp")}</p>
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        {state !== "off" && <Button variant="outline" disabled={busy} onClick={() => void save(false)}>{t("turnOff")}</Button>}
        <Button disabled={busy || !canTurnOn || !keyReady || (state === "on" && !changed)} onClick={() => void save(true)}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t(state === "on" ? "save" : "turnOn")}
        </Button>
      </div>
    </div>
  );
}
