"use client";

/**
 * Commerce → Settings → Marketing (v3.1-f): one reminder for a cash-on-delivery question nobody answered, then a tag and, when the
 * admin chose it, an automatic cancel. Nothing renders while the switch is off (the API answers 404). Admins edit; agents read
 * (the API and RLS enforce the same rule).
 */
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertTriangle, Loader2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { COD_FOLLOWUP_LIMITS as LIMITS } from "@/lib/commerce/cod-followup-rules";
import type { CodFollowupInput, CodFollowupView } from "@/lib/commerce/cod-followup-settings";
import { useReportDirty } from "./section-dirty";

const URL = "/api/commerce/marketing-settings/cod-followup";

/** As typed: hours are text until they are saved. */
export interface CodFollowupDraft { enabled: boolean; reminder: string; final: string; autoCancel: boolean }

const hours = (minutes: number) => String(Math.round((minutes / 60) * 100) / 100);
export const toCodFollowupDraft = (view: CodFollowupInput): CodFollowupDraft => ({
  enabled: view.enabled, reminder: hours(view.reminder_gap_minutes), final: hours(view.final_gap_minutes), autoCancel: view.auto_cancel,
});

const minutes = (text: string, min: number, max: number): number | null => {
  const n = text.trim() ? Math.round(Number(text) * 60) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** The body to save, or null when a number is missing or out of range. */
export function toCodFollowupInput(draft: CodFollowupDraft): CodFollowupInput | null {
  const reminder = minutes(draft.reminder, LIMITS.reminderMin, LIMITS.reminderMax);
  const final = minutes(draft.final, LIMITS.finalMin, LIMITS.finalMax);
  if (reminder === null || final === null) return null;
  return { enabled: draft.enabled, reminder_gap_minutes: reminder, final_gap_minutes: final, auto_cancel: draft.autoCancel };
}

export function CodFollowupCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.codFollowup");
  const [view, setView] = useState<CodFollowupView | null>(null);
  const [draft, setDraft] = useState<CodFollowupDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useReportDirty("cod-followup", view !== null && JSON.stringify(draft) !== JSON.stringify(toCodFollowupDraft(view)));

  const show = (next: CodFollowupView) => {
    setView(next);
    setDraft(toCodFollowupDraft(next));
  };
  useEffect(() => {
    void (async () => {
      const res = await authFetch(URL, { cache: "no-store" });
      if (res.ok) show((await res.json()) as CodFollowupView);
    })().catch(() => undefined);
  }, []);

  if (!view || !draft) return null;
  const save = async () => {
    const body = toCodFollowupInput(draft);
    if (!body) return void toast.error(t("errors.invalid"));
    setBusy(true);
    const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => null)) as (CodFollowupView & { code?: string }) | null;
    if (!res?.ok || !data) return void toast.error(t(data?.code === "invalid" ? "errors.invalid" : "errors.failed"));
    show(data);
    toast.success(t("saved"));
  };
  return <CodFollowupForm view={view} draft={draft} canEdit={canEdit} busy={busy} onChange={setDraft} onSave={() => void save()} />;
}

export function CodFollowupForm({ view, draft, canEdit, busy, onChange, onSave }: {
  view: CodFollowupView; draft: CodFollowupDraft; canEdit: boolean; busy: boolean; onChange: (draft: CodFollowupDraft) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.codFollowup");
  const set = (patch: Partial<CodFollowupDraft>) => onChange({ ...draft, ...patch });
  const gap = (id: string, label: string, value: string, change: (value: string) => void, min: number, max: number) => (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} aria-describedby={`${id}-range`} inputMode="decimal" value={value} disabled={!canEdit} onChange={(e) => change(e.target.value)} />
      <p id={`${id}-range`} className="text-xs text-muted-foreground">{t("range", { min: min / 60, max: max / 60 })}</p>
    </div>
  );
  const warnings = [
    ...(view.shop_asks || view.woo_available ? [] : [t("shopDoesNotAsk")]),
    ...(view.has_template ? [] : [t("noTemplate")]),
  ];

  return (
    <Card id="cod-followup">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("help")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {warnings.map((text) => (
          <p key={text} role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {text}
          </p>
        ))}
        <div className="flex items-center gap-2">
          <Checkbox id="cf-enabled" checked={draft.enabled} disabled={!canEdit} onCheckedChange={(v) => set({ enabled: v === true })} />
          <Label htmlFor="cf-enabled" className="text-sm font-medium">{t("enabled")}</Label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {gap("cf-reminder", t("reminderGap"), draft.reminder, (reminder) => set({ reminder }), LIMITS.reminderMin, LIMITS.reminderMax)}
          {gap("cf-final", t("finalGap"), draft.final, (final) => set({ final }), LIMITS.finalMin, LIMITS.finalMax)}
        </div>
        <div className="flex items-center gap-2">
          <Checkbox id="cf-cancel" aria-describedby="cf-cancel-help" checked={draft.autoCancel} disabled={!canEdit} onCheckedChange={(v) => set({ autoCancel: v === true })} />
          <Label htmlFor="cf-cancel" className="text-sm font-medium">{t("autoCancel")}</Label>
        </div>
        <p id="cf-cancel-help" className="text-sm text-muted-foreground">{t("autoCancelHelp")}</p>
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
          <li>{t("notes.template")}</li>
          {view.woo_available && <li>{t("notes.woocommerce")}</li>}
          <li>{t("notes.shopify")}</li>
          <li>{t("notes.keep")}</li>
        </ul>
        {canEdit && (
          <Button type="button" onClick={onSave} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
