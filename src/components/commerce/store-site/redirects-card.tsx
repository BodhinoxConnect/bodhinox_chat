"use client";

/**
 * Commerce -> Online store -> Redirects (store plan Phase 8, batch 7): send an old shop address to a new one. Both are paths inside the
 * shop (never another site); a rule only applies when the old address would otherwise be "page not found", so a live page is never
 * hidden. Admins edit; agents read (the API and RLS enforce the same rule). Opens in a side panel: a shop can have 200 of them.
 */
import { useCallback, useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ArrowRight, Loader2, Trash2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { REDIRECT_LIMIT } from "@/lib/commerce/shop-insights-rules";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";

interface Rule { id: string; from: string; to: string; code: 301 | 302; created_at: string }
export interface Redirects { rules: Rule[]; handle: string }

const readRedirects = async (): Promise<Redirects | null> => {
  const res = await authFetch("/api/commerce/redirects", { cache: "no-store" }).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json()) as { redirects: Rule[]; handle: string };
  return { rules: data.redirects, handle: data.handle };
};

/** The shop's redirects (null until they are loaded, or when they cannot be). */
export function useRedirects() {
  const [redirects, setRedirects] = useState<Redirects | null>(null);
  useEffect(() => {
    let live = true;
    void readRedirects().then((next) => { if (live) setRedirects(next); });
    return () => { live = false; };
  }, []);
  // A failed reload keeps the list that is there.
  const reload = useCallback(async () => {
    const next = await readRedirects();
    if (next) setRedirects(next);
  }, []);
  return { redirects, reload };
}

export function RedirectsSheet({ redirects, canEdit, onChanged, onClose }: {
  redirects: Redirects; canEdit: boolean; onChanged: () => Promise<void>; onClose: () => void;
}) {
  const t = useTranslations("Commerce.storeSite.redirects");
  const te = useTranslations("Commerce.settings.errors");
  const format = useFormatter();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [code, setCode] = useState<301 | 302>(301);
  const [busy, setBusy] = useState(false);
  const fail = (data: { code?: string }) => toast.error(data.code && te.has(data.code as never) ? te(data.code as never) : te("invalid"));

  const add = async () => {
    setBusy(true);
    const res = await authFetch("/api/commerce/redirects", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, to, code }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as { redirect?: Rule; code?: string } | undefined;
    setBusy(false);
    if (!res?.ok || !data?.redirect) { fail(data ?? {}); return; }
    setFrom("");
    setTo("");
    await onChanged();
    toast.success(t("added"));
  };

  const remove = async (id: string) => {
    const res = await authFetch(`/api/commerce/redirects/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) { fail({}); return; }
    await onChanged();
  };

  const prefix = redirects.handle ? `/s/${redirects.handle}` : "/s/…";
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" size="md" className="gap-0 p-0">
        <SheetHeader className="border-b border-separator p-4 pr-12 sm:px-6">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("hint", { max: REDIRECT_LIMIT })}</SheetDescription>
        </SheetHeader>
        {canEdit && (
          <form className="space-y-3 border-b border-separator p-4 sm:px-6" onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="redirect-from">{t("from")}</Label>
                <Input id="redirect-from" value={from} maxLength={220} placeholder="/old-oil" onChange={(e) => setFrom(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="redirect-to">{t("to")}</Label>
                <Input id="redirect-to" value={to} maxLength={220} placeholder="/p/…" onChange={(e) => setTo(e.target.value)} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{t("pathHint", { prefix })}</p>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <SegmentedControl aria-label={t("type")} value={String(code)} onValueChange={(v) => setCode(Number(v) === 302 ? 302 : 301)}
                options={[{ value: "301", label: t("permanent") }, { value: "302", label: t("temporary") }]} />
              <Button type="submit" className="min-h-11 sm:min-h-9" disabled={busy || !from.trim() || !to.trim()}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("add")}
              </Button>
            </div>
          </form>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-6">
          {redirects.rules.length === 0 ? <p className="py-6 text-sm text-muted-foreground">{t("none")}</p> : (
            <ul className="divide-y divide-separator text-sm">
              {redirects.rules.map((r) => (
                <li key={r.id} className="flex items-center gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-1.5 break-all">
                      {r.from}<ArrowRight className="size-3.5 shrink-0 text-muted-foreground" role="img" aria-label={t("goesTo")} />{r.to}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{r.code === 301 ? t("permanent") : t("temporary")} · {format.dateTime(new Date(r.created_at), { dateStyle: "medium" })}</p>
                  </div>
                  {canEdit && (
                    <Button type="button" variant="ghost" size="icon" aria-label={t("remove", { from: r.from })} onClick={() => remove(r.id)}>
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
