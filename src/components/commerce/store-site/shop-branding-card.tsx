"use client";

/**
 * Commerce → Online store → Remove Bodhinox branding (v1.4-g). Shown only while the server sends the setting (the switch is on).
 * Admins change it, saved at once; agents read. Without the plan feature it can only be switched off.
 */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { ShopBrandingSetting } from "@/lib/commerce/shop-branding";

interface Props { branding: ShopBrandingSetting; shopSaved: boolean; canEdit: boolean; onSaved: (branding: ShopBrandingSetting) => void }

export function ShopBrandingCard({ branding, shopSaved, canEdit, onSaved }: Props) {
  const t = useTranslations("Commerce.storeSite.branding");
  const te = useTranslations("Commerce.settings.errors");
  // The choice being saved; null shows the saved one, so a refused save goes back by itself.
  const [pending, setPending] = useState<boolean | null>(null);

  const save = async (hideBranding: boolean) => {
    setPending(hideBranding);
    const res = await authFetch("/api/commerce/store-site/branding", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hideBranding }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({})) ?? {}) as { branding?: ShopBrandingSetting; code?: string };
    if (res?.ok && data.branding) {
      onSaved(data.branding);
      toast.success(t("saved"));
    } else {
      toast.error(res?.status === 402 ? t("needsPlan") : data.code && te.has(data.code as never) ? te(data.code as never) : te("invalid"));
    }
    setPending(null);
  };

  return (
    <Card id="branding">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("hint")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-3">
          <Switch id="shop-hide-branding" checked={pending ?? branding.hidden} onCheckedChange={(on) => void save(on)}
            disabled={!canEdit || !shopSaved || pending !== null || (!branding.allowed && !branding.hidden)} />
          <Label htmlFor="shop-hide-branding">{t("label")}</Label>
        </div>
        {!shopSaved && <p className="text-sm text-muted-foreground">{t("needsShop")}</p>}
        {!branding.allowed && <p className="text-sm text-muted-foreground">{t("needsPlan")}</p>}
        <p className="text-xs text-muted-foreground">{t("iconHint")}</p>
        <p className="text-xs text-muted-foreground">{t("addressNote")}</p>
      </CardContent>
    </Card>
  );
}
