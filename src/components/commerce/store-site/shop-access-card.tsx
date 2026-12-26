"use client";

/**
 * Commerce → Online store → Who can see the shop (store plan Phase 8): open, behind a password, or "coming
 * soon". Admins edit; agents read (the API and RLS enforce the same rule). The password is write-only: the
 * server keeps only a salted hash and says whether one is set.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SHOP_ACCESS_MODES, type ShopAccessMode } from "@/lib/commerce/selling-rules";
import { ChoiceList, ChoiceRow } from "@/components/ui/choice-list";
import { DetailsDialog } from "./store-dialogs";

export interface ShopAccess { mode: ShopAccessMode; passwordSet: boolean; comingSoonMessage: string | null; shopSaved: boolean }

const readAccess = async (): Promise<ShopAccess | null> => {
  const res = await authFetch("/api/commerce/shop-access", { cache: "no-store" }).catch(() => null);
  return res?.ok ? ((await res.json()) as { access: ShopAccess }).access : null;
};

/** The shop's access setting (null until it is loaded, or when it cannot be). */
export function useShopAccess() {
  const [access, setAccess] = useState<ShopAccess | null>(null);
  useEffect(() => {
    let live = true;
    void readAccess().then((next) => { if (live) setAccess(next); });
    return () => { live = false; };
  }, []);
  const reload = useCallback(async () => setAccess(await readAccess()), []);
  return { access, setAccess, reload };
}

export function ShopAccessDialog({ access, canEdit, onSaved, onClose }: {
  access: ShopAccess; canEdit: boolean; onSaved: (access: ShopAccess) => void; onClose: () => void;
}) {
  const t = useTranslations("Commerce.storeSite.access");
  const te = useTranslations("Commerce.settings.errors");
  const [mode, setMode] = useState<ShopAccessMode>(access.mode);
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState(access.comingSoonMessage ?? "");
  const [busy, setBusy] = useState(false);
  const passwordOk = password === "" || (password.length >= 6 && password.length <= 72);
  const needsPassword = mode === "password" && !access.passwordSet && password === "";

  const save = async () => {
    setBusy(true);
    const res = await authFetch("/api/commerce/shop-access", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, password: password || undefined, comingSoonMessage: message.trim() || null }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { access?: ShopAccess; code?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !data?.access) {
      toast.error(data?.code && te.has(data.code as never) ? te(data.code as never) : te("invalid"));
      return;
    }
    toast.success(t("saved"));
    onSaved(data.access);
    onClose();
  };

  return (
    <DetailsDialog title={t("title")} hint={t("hint")} canEdit={canEdit} busy={busy} blocked={!access.shopSaved || !passwordOk || needsPassword} onSave={save} onClose={onClose}>
      <div className="space-y-3">
        {!access.shopSaved && <p className="text-sm text-muted-foreground">{t("needsShop")}</p>}
        {/* One grouped list; the password or the coming-soon message opens inside its own row. */}
        <ChoiceList label={t("title")}>
          {SHOP_ACCESS_MODES.map((m) => (
            <ChoiceRow key={m} name="shop-access" value={m} checked={mode === m} label={t(`modes.${m}`)} help={t(`modeHints.${m}`)}
              disabled={!canEdit || !access.shopSaved || busy} onChoose={() => setMode(m)}>
              {m === "password" && (
                <div className="space-y-1.5">
                  <Label htmlFor="shop-access-password">{access.passwordSet ? t("newPassword") : t("password")}</Label>
                  <Input id="shop-access-password" type="password" autoComplete="new-password" maxLength={72} disabled={!canEdit || busy}
                    value={password} onChange={(e) => setPassword(e.target.value)} />
                  {passwordOk
                    ? <p className="text-xs text-muted-foreground">{access.passwordSet ? t("passwordKept") : t("passwordHint")}</p>
                    : <p className="text-xs text-destructive" role="alert">{t("passwordLength")}</p>}
                </div>
              )}
              {m === "coming_soon" && (
                <div className="space-y-1.5">
                  <Label htmlFor="shop-access-message">{t("message")}</Label>
                  <Textarea id="shop-access-message" rows={2} maxLength={500} disabled={!canEdit || busy} value={message} onChange={(e) => setMessage(e.target.value)} />
                  <p className="text-xs text-muted-foreground">{t("messageHint")}</p>
                </div>
              )}
            </ChoiceRow>
          ))}
        </ChoiceList>
        <p className="text-xs text-muted-foreground">{t("previewNote")}</p>
      </div>
    </DetailsDialog>
  );
}
