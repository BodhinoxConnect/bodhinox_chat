"use client";

/**
 * Commerce → Settings → Marketing (v1.4-j): win-back messages, and the reorder reminder for Shopify and WooCommerce orders. Renders
 * nothing while WINBACK_REMINDERS_ENABLED is off. Admins edit; agents read (the API and RLS enforce the same rule).
 */
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertTriangle, Loader2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import type { NoticeTemplateOption, NoticeTemplatesView } from "@/lib/commerce/notice-templates";
import { WINBACK_LIMITS as LIMITS, type WinbackInput, type WinbackView } from "@/lib/commerce/winback-config";
import { LoadFailedCard, useCardLoad } from "./card-load";
import { useReportDirty } from "./section-dirty";

const URL = "/api/commerce/marketing-settings/winback";
const NO_TEMPLATE = "none";
const SAVE_ERRORS: Record<string, string> = {
  template: "errors.template", template_needs_code: "errors.templateNeedsCode", template_has_code: "errors.templateHasCode", needs_shop: "errors.needsShop",
};

type View = Extract<WinbackView, { available: true }>;
/** As typed: numbers are text until they are saved. `template` is "name|language", or "none"; empty `reorderDays` = off. */
export interface WinbackDraft { enabled: boolean; days: string; template: string; coupon: boolean; percent: string; validHours: string; reorderDays: string }

export const toWinbackDraft = (view: View): WinbackDraft => ({
  enabled: view.enabled, days: String(view.after_days), template: view.template ? `${view.template.name}|${view.template.language}` : NO_TEMPLATE,
  coupon: view.coupon !== null, percent: view.coupon ? String(view.coupon.percent_bps / 100) : "10", validHours: view.coupon ? String(view.coupon.hours) : "72",
  reorderDays: view.external_reorder_after_days === null ? "" : String(view.external_reorder_after_days),
});

const whole = (text: string, min: number, max: number): number | null => {
  const n = text.trim() ? Number(text) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** The body to save, or the message to show when a field is missing or out of range. */
export function toWinbackInput(draft: WinbackDraft): WinbackInput | "errors.invalid" | "errors.template" {
  const days = whole(draft.days, LIMITS.daysMin, LIMITS.daysMax);
  const bps = draft.percent.trim() ? Math.round(Number(draft.percent) * 100) : NaN;
  const hours = whole(draft.validHours, LIMITS.hoursMin, LIMITS.hoursMax);
  const reorder = draft.reorderDays.trim() ? whole(draft.reorderDays, LIMITS.reorderDaysMin, LIMITS.reorderDaysMax) : null;
  if (days === null || (draft.reorderDays.trim() && reorder === null)) return "errors.invalid";
  if (draft.coupon && (!(bps >= LIMITS.bpsMin && bps <= LIMITS.bpsMax) || hours === null)) return "errors.invalid";
  const at = draft.template.lastIndexOf("|"); // a language never holds one
  if (draft.enabled && at < 1) return "errors.template";
  return {
    enabled: draft.enabled, after_days: days, template: at < 1 ? null : { name: draft.template.slice(0, at), language: draft.template.slice(at + 1) },
    coupon: draft.coupon ? { percent_bps: bps, hours: hours! } : null, external_reorder_after_days: reorder,
  };
}

export function WinbackCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.winback");
  const [view, setView] = useState<View | null>(null);
  const [options, setOptions] = useState<NoticeTemplateOption[]>([]);
  const [draft, setDraft] = useState<WinbackDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useReportDirty("winback", view !== null && JSON.stringify(draft) !== JSON.stringify(toWinbackDraft(view)));

  const show = useCallback((next: View) => {
    setView(next);
    setDraft(toWinbackDraft(next));
  }, []);
  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch(URL, { cache: "no-store" });
    const data = res.ok ? ((await res.json()) as WinbackView) : null;
    if (!data?.available) return res;
    show(data);
    const templates = await authFetch("/api/commerce/notice-templates", { cache: "no-store" });
    if (templates.ok) setOptions(((await templates.json()) as { templates: NoticeTemplatesView }).templates.options.filter((o) => o.category === "MARKETING"));
    return templates;
  }, [show]));

  if (!view || !draft) return failed ? <LoadFailedCard title={t("title")} onRetry={() => void load()} /> : null;
  const save = async () => {
    const body = toWinbackInput(draft);
    if (typeof body === "string") return void toast.error(t(body));
    setBusy(true);
    const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => null)) as (WinbackView & { reason?: string }) | null;
    if (!res?.ok || !data?.available) return void toast.error(t(SAVE_ERRORS[data?.reason ?? ""] ?? "errors.invalid"));
    show(data);
    toast.success(t("saved"));
  };
  return <WinbackForm view={view} draft={draft} options={options} canEdit={canEdit} busy={busy} onChange={setDraft} onSave={() => void save()} />;
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {children}
    </p>
  );
}

export function WinbackForm({ view, draft, options, canEdit, busy, onChange, onSave }: {
  view: View; draft: WinbackDraft; options: NoticeTemplateOption[]; canEdit: boolean; busy: boolean;
  onChange: (draft: WinbackDraft) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.winback");
  const set = (patch: Partial<WinbackDraft>) => onChange({ ...draft, ...patch });
  const count = (...statuses: string[]) => view.stats.filter((s) => statuses.includes(s.status)).reduce((sum, s) => sum + s.count, 0);
  const [sent, notSent, review] = [count("sent"), count("skipped", "failed"), count("outcome_unknown")];
  const listed = draft.template === NO_TEMPLATE || options.some((o) => `${o.name}|${o.language}` === draft.template);
  const unusable = draft.enabled && draft.template !== NO_TEMPLATE && draft.template === toWinbackDraft(view).template && !view.template_usable;

  return (
    <Card id="winback">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("help")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!view.segments_ready && <Notice>{t("segmentsOff")}</Notice>}
        <div className="flex items-center gap-2">
          <Checkbox id="wb-enabled" checked={draft.enabled} disabled={!canEdit} onCheckedChange={(v) => set({ enabled: v === true })} />
          <Label htmlFor="wb-enabled" className="text-sm font-medium">{t("enabled")}</Label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="wb-days">{t("afterDays", { min: LIMITS.daysMin, max: LIMITS.daysMax })}</Label>
            <Input id="wb-days" inputMode="numeric" value={draft.days} disabled={!canEdit} onChange={(e) => set({ days: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="wb-template">{t("template")}</Label>
            <OptionSelect id="wb-template" value={draft.template} disabled={!canEdit} onValueChange={(v) => set({ template: v })} placeholder={t("template")}
              options={[{ value: NO_TEMPLATE, label: t("noTemplate") },
                ...(listed ? [] : [{ value: draft.template, label: draft.template.replaceAll("|", " · ") }]),
                ...options.map((o) => ({ value: `${o.name}|${o.language}`, label: `${o.name} (${o.language})` }))]} />
          </div>
        </div>
        {unusable && <Notice>{t("templateNotUsable")}</Notice>}
        <div className="flex items-center gap-2">
          <Checkbox id="wb-coupon" checked={draft.coupon} disabled={!canEdit} onCheckedChange={(v) => set({ coupon: v === true })} />
          <Label htmlFor="wb-coupon" className="text-sm font-medium">{t("addCoupon")}</Label>
        </div>
        {draft.coupon && (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="wb-percent">{t("percent")}</Label>
                <Input id="wb-percent" inputMode="decimal" value={draft.percent} disabled={!canEdit} onChange={(e) => set({ percent: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="wb-hours">{t("validHours", { min: LIMITS.hoursMin, max: LIMITS.hoursMax })}</Label>
                <Input id="wb-hours" inputMode="numeric" value={draft.validHours} disabled={!canEdit} onChange={(e) => set({ validHours: e.target.value })} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{t("couponNote")}</p>
          </>
        )}
        {sent + notSent + review > 0 && (
          <p className="text-xs text-muted-foreground">
            {t("statsSent", { count: sent })} · {t("statsNotSent", { count: notSent })}
            {review > 0 && <> · <span className="text-destructive">{t("statsReview", { count: review })}</span></>}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t("rules", { window: LIMITS.crossingDays, cap: LIMITS.capDays })}</p>
        <p className="text-xs text-muted-foreground">{t("variablesHelp", { name: "{{1}}", link: "{{2}}", code: "{{3}}", hours: "{{4}}" })}</p>

        <div className="space-y-3 border-t pt-4">
          <div className="space-y-1">
            <h3 className="text-sm font-medium">{t("reorderTitle")}</h3>
            <p className="text-sm text-muted-foreground">{t("reorderHelp")}</p>
          </div>
          <div className="space-y-1 sm:max-w-xs">
            <Label htmlFor="wb-reorder">{t("reorderDays", { min: LIMITS.reorderDaysMin, max: LIMITS.reorderDaysMax })}</Label>
            <Input id="wb-reorder" inputMode="numeric" value={draft.reorderDays} disabled={!canEdit} onChange={(e) => set({ reorderDays: e.target.value })} />
          </div>
          {draft.reorderDays.trim() !== "" && !view.external_orders_on && <Notice>{t("externalOrdersOff")}</Notice>}
          {draft.reorderDays.trim() !== "" && !view.reorder_template_set && <Notice>{t("reorderNoTemplate")}</Notice>}
        </div>
        {canEdit && (
          <Button type="button" onClick={onSave} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
