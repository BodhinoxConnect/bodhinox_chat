"use client";

/**
 * Commerce → Settings → Marketing → Link page grid and form (v2.4-e2, LINK_PAGE_V2_ENABLED; hidden while the API answers 404).
 * The page's Instagram posts (12, refreshed by the worker every 6 hours) and what each opens: the post, one of the page's
 * links, or a published product. Also which live web form (v2.4-f) the page shows. Admins edit; agents read.
 */
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { LinkPageGridView } from "@/lib/commerce/link-page-grid";
import { LoadFailedCard, useCardLoad } from "./card-load";

const NONE = "none";

function Pick({ id, label, value, options, disabled, onChange }: {
  id?: string; label: string; value: string | null; options: { value: string; label: string }[]; disabled: boolean; onChange: (value: string | null) => void;
}) {
  return (
    <Select value={value ?? NONE} items={options} disabled={disabled} onValueChange={(v) => onChange(!v || v === NONE ? null : String(v))}>
      <SelectTrigger id={id} aria-label={label}><SelectValue /></SelectTrigger>
      <SelectContent>
        {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

export function LinkPageGridCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.linkPageGrid");
  const te = useTranslations("Commerce.settings.errors");
  const [grid, setGrid] = useState<LinkPageGridView | null>(null);
  const [busy, setBusy] = useState(false);

  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch("/api/commerce/link-page/grid", { cache: "no-store" });
    if (res.ok) setGrid(((await res.json()) as { grid: LinkPageGridView }).grid);
    return res;
  }, []));
  if (!grid) return failed ? <LoadFailedCard title={t("title")} onRetry={() => void load()} /> : null;
  const set = (patch: Partial<LinkPageGridView>) => setGrid({ ...grid, ...patch });

  const targetOptions = [
    { value: NONE, label: t("targetNone") },
    ...grid.choices.links.map((l) => ({ value: l.key, label: t("targetLink", { label: l.label }) })),
    ...grid.choices.products.map((p) => ({ value: p.key, label: t("targetProduct", { name: p.name }) })),
  ];

  const save = async () => {
    setBusy(true);
    const res = await authFetch("/api/commerce/link-page/grid", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: grid.enabled, instagram_account_id: grid.instagramAccountId,
        ...(grid.forms ? { web_form_id: grid.webFormId } : {}),
        targets: Object.fromEntries(grid.tiles.map((tile) => [tile.mediaId, tile.targetKey])),
      }),
    }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => ({}))) as { grid?: LinkPageGridView; code?: string };
    if (!res?.ok || !data.grid) { toast.error(data.code && te.has(data.code as never) ? te(data.code as never) : te("invalid")); return; }
    setGrid(data.grid);
    toast.success(t("saved"));
  };

  return (
    <Card id="link-page-grid">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start gap-2">
          <Checkbox id="lpg-enabled" checked={grid.enabled} disabled={!canEdit} onCheckedChange={(v) => set({ enabled: v === true })} />
          <Label htmlFor="lpg-enabled" className="text-sm font-medium leading-snug">{t("enabled")}</Label>
        </div>
        <div className="space-y-1">
          <Label htmlFor="lpg-account">{t("account")}</Label>
          {grid.accounts.length === 0
            ? <p className="text-xs text-muted-foreground">{t("noAccounts")}</p>
            : <Pick id="lpg-account" label={t("account")} value={grid.instagramAccountId} disabled={!canEdit}
                options={[{ value: NONE, label: t("accountNone") }, ...grid.accounts.map((a) => ({ value: a.id, label: a.username ? `@${a.username}` : a.id }))]}
                onChange={(v) => set({ instagramAccountId: v })} />}
        </div>
        {grid.errorCode && <p className="text-xs text-red-700">{t(`errors.${grid.errorCode}`)}</p>}
        {grid.enabled && grid.tiles.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-sm font-medium">{t("tiles")}</h3>
            {grid.stale && <p className="text-xs text-muted-foreground">{t("staleNotice")}</p>}
            <ul className="grid gap-3 sm:grid-cols-2">
              {grid.tiles.map((tile, i) => (
                <li key={tile.mediaId} className="flex items-center gap-3">
                  {/* eslint-disable-next-line @next/next/no-img-element -- Instagram's own image address */}
                  <img src={tile.previewUrl} alt={t("tileAlt", { n: i + 1 })} referrerPolicy="no-referrer" className="size-14 shrink-0 rounded object-cover" />
                  <div className="min-w-0 flex-1">
                    <Pick label={t("target", { n: i + 1 })} value={tile.targetKey} options={targetOptions} disabled={!canEdit}
                      onChange={(v) => set({ tiles: grid.tiles.map((x) => (x.mediaId === tile.mediaId ? { ...x, targetKey: v } : x)) })} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {grid.forms && (
          <div className="space-y-1">
            <Label htmlFor="lpg-form">{t("form")}</Label>
            <Pick id="lpg-form" label={t("form")} value={grid.webFormId} disabled={!canEdit}
              options={[{ value: NONE, label: t("formNone") }, ...grid.forms.map((f) => ({ value: f.id, label: f.name }))]}
              onChange={(v) => set({ webFormId: v })} />
            <p className="text-xs text-muted-foreground">{t("formHint")}</p>
          </div>
        )}
        {canEdit && (
          <Button onClick={save} disabled={busy || (grid.enabled && !grid.instagramAccountId)}>
            {busy && <Loader2 className="size-4 animate-spin" />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
