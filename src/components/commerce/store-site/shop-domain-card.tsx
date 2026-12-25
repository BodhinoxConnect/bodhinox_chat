"use client";

/**
 * Commerce → Online store → Your own web address (v1.4-f): claim an address, add the DNS records, remove it. Admins edit; agents read
 * (the API and RLS enforce the same rule). Nothing is shown while the feature is off (the API answers 404). `locked`: the plan has no
 * online store any more; only a workspace that still has an address sees the card, to take it off.
 */
import { useCallback, useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ShopDomainReply } from "@/lib/commerce/shop-domains";

const API = "/api/commerce/shop-domain";

export function ShopDomainCard({ canEdit, locked = false }: { canEdit: boolean; locked?: boolean }) {
  const t = useTranslations("Commerce.storeSite.domain");
  const te = useTranslations("Commerce.settings.errors");
  const format = useFormatter();
  const [data, setData] = useState<ShopDomainReply | null>(null);
  const [hostname, setHostname] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);

  const load = useCallback(async () => {
    const res = await authFetch(API, { cache: "no-store" }).catch(() => null);
    if (res?.ok) setData((await res.json()) as ShopDomainReply);
    // 402: no online store in the plan and no address left.
    else if (res?.status === 402) setData(null);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the state is set after the request answers
    void load();
  }, [load]);

  if (!data) return null;
  const { domain } = data;

  /** One change; true when the server accepted it. */
  const send = async (path: string, init: RequestInit): Promise<boolean> => {
    setBusy(true);
    const res = await authFetch(path, init).catch(() => null);
    setBusy(false);
    if (res?.ok) return true;
    const body = (await res?.json().catch(() => ({}))) as { code?: string } | undefined;
    toast.error(body?.code && te.has(body.code as never) ? te(body.code as never) : t("failed"));
    return false;
  };

  const claim = async () => {
    if (!(await send(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostname }) }))) return;
    setHostname("");
    await load();
  };
  const check = async () => {
    if (!(await send(`${API}/check`, { method: "POST" }))) return;
    toast.success(t("checking"));
    // The check runs in the background: look again shortly.
    window.setTimeout(() => void load(), 8_000);
  };
  const remove = async () => {
    if (!(await send(API, { method: "DELETE" }))) return;
    toast.success(t("removed"));
    await load();
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  return (
    <Card id="domain">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("hint")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!data.shopSaved && <p className="text-sm text-muted-foreground">{t("needsShop")}</p>}
        {!domain && data.shopSaved && (canEdit ? (
          <form className="space-y-1.5 sm:max-w-md" onSubmit={(e) => { e.preventDefault(); void claim(); }}>
            <Label htmlFor="shop-domain">{t("address")}</Label>
            <div className="flex gap-2">
              <Input id="shop-domain" value={hostname} maxLength={253} placeholder="shop.yourbrand.com" autoComplete="off" autoCapitalize="none" spellCheck={false}
                onChange={(e) => setHostname(e.target.value)} />
              <Button type="submit" disabled={busy || !hostname.trim()}>{busy && <Loader2 className="size-4 animate-spin" />}{t("add")}</Button>
            </div>
            <p className="text-xs text-muted-foreground">{t("addressHint")}</p>
          </form>
        ) : <p className="text-sm text-muted-foreground">{t("none")}</p>)}

        {domain && (
          <>
            <div className="space-y-1">
              <p className="text-sm font-medium break-all">{domain.hostname}</p>
              <p className="text-sm text-muted-foreground" role="status">{t(`status.${domain.status}`)}</p>
              {domain.checkError && (
                <p className="text-sm text-amber-700 dark:text-amber-300">
                  {domain.status === "pending" || domain.checkError === "taken" ? t(`checkError.${domain.checkError}`)
                    : t(domain.status === "stopped" ? (domain.checkError === "mismatch" ? "stoppedMismatch" : "stoppedNotFound") : "recordMissing")}
                  {domain.lastCheckedAt && ` ${t("lastChecked", { time: format.dateTime(new Date(domain.lastCheckedAt), { dateStyle: "medium", timeStyle: "short" }) })}`}
                </p>
              )}
            </div>
            <div className="space-y-2">
              <p className="text-sm">{t("recordsHint")}</p>
              <ul className="divide-y rounded-md border text-sm">
                {domain.records.map((record) => (
                  <li key={record.purpose} className="grid gap-1 px-3 py-2">
                    <span className="text-xs font-medium text-muted-foreground">{record.type}</span>
                    {([["recordName", record.name], ["recordValue", record.value]] as const).map(([label, value]) => (
                      <span key={label} className="flex items-center gap-2">
                        <span className="w-14 shrink-0 text-xs text-muted-foreground">{t(label)}</span>
                        <code className="min-w-0 flex-1 break-all text-xs">{value}</code>
                        <Button type="button" variant="ghost" size="icon" aria-label={t("copy", { value })} onClick={() => void copy(value)}><Copy className="size-4" aria-hidden /></Button>
                      </span>
                    ))}
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex flex-wrap gap-2">
              {domain.url && (
                <a href={domain.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline" })}><ExternalLink className="size-4" aria-hidden />{t("open")}</a>
              )}
              {canEdit && !locked && (domain.status === "pending" || domain.status === "stopped") && (
                <Button type="button" onClick={() => void check()} disabled={busy}>{busy && <Loader2 className="size-4 animate-spin" />}{t("checkNow")}</Button>
              )}
              {canEdit && <Button type="button" variant="outline" disabled={busy} onClick={() => setRemoving(true)}>{t("remove")}</Button>}
            </div>
            <ConfirmDialog open={removing} onOpenChange={setRemoving} destructive title={t("removeTitle", { address: domain.hostname })}
              body={t("removeBody")} confirmLabel={t("remove")} onConfirm={remove} />
          </>
        )}
      </CardContent>
    </Card>
  );
}
