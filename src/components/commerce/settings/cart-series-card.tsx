"use client";

/**
 * Commerce → Settings → Marketing, the abandoned cart series (v1.4-a): up to three reminders, each with its own marketing template
 * and an optional single-use discount code that ends. Renders nothing while CART_REMINDER_SERIES_ENABLED is off. The first
 * reminder's delay is the store's own setting (Notifications), shown here read-only. Admins edit; agents read (the API and RLS
 * enforce the same rule).
 */
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Plus, Trash2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { CART_SERIES_LIMITS as LIMITS, CART_SERIES_MAX_STEPS, type CartSeriesStep, type CartSeriesView } from "@/lib/commerce/cart-series-config";
import type { NoticeTemplateOption, NoticeTemplatesView } from "@/lib/commerce/notice-templates";
import { LoadFailedCard, useCardLoad } from "./card-load";
import { useReportDirty } from "./section-dirty";

const URL = "/api/commerce/marketing-settings/cart-series";

const SAVE_ERRORS: Record<string, string> = {
  template: "errors.template", template_needs_code: "errors.templateNeedsCode", template_has_code: "errors.templateHasCode",
};

/** One step as typed: hours and percent are text until they are saved. `template` is "name|language". */
export interface StepDraft { waitHours: string; template: string; coupon: boolean; percent: string; validHours: string }

const newStep = (first: boolean): StepDraft => ({ waitHours: first ? "" : "24", template: "", coupon: false, percent: "10", validHours: "48" });

export const toDrafts = (steps: CartSeriesStep[] | null): StepDraft[] => (steps ?? []).map((s) => ({
  ...newStep(s.delay_minutes === null), waitHours: s.delay_minutes === null ? "" : String(s.delay_minutes / 60), template: `${s.template_name}|${s.language}`,
  ...(s.coupon ? { coupon: true, percent: String(s.coupon.percent_bps / 100), validHours: String(s.coupon.hours) } : {}),
}));

const scaled = (text: string, by: number, min: number, max: number): number | null => {
  const n = text.trim() ? Math.round(Number(text) * by) : NaN;
  return n >= min && n <= max ? n : null;
};

/** The steps to save; null when a field is missing or out of range. No steps = back to the one reminder. */
export function toSteps(drafts: StepDraft[]): { steps: CartSeriesStep[] | null } | null {
  const steps: CartSeriesStep[] = [];
  for (const [i, d] of drafts.entries()) {
    const at = d.template.lastIndexOf("|"); // a language never holds one
    const delay = i === 0 ? null : scaled(d.waitHours, 60, LIMITS.laterDelayMin, LIMITS.laterDelayMax);
    const percent = scaled(d.percent, 100, LIMITS.couponBpsMin, LIMITS.couponBpsMax);
    const hours = scaled(d.validHours, 1, LIMITS.couponHoursMin, LIMITS.couponHoursMax);
    if (at < 1 || (i > 0 && delay === null) || (d.coupon && (percent === null || hours === null))) return null;
    steps.push({ delay_minutes: delay, template_name: d.template.slice(0, at), language: d.template.slice(at + 1),
      coupon: d.coupon ? { percent_bps: percent!, hours: hours! } : null });
  }
  return { steps: steps.length ? steps : null };
}

export function CartSeriesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.cartSeries");
  const [view, setView] = useState<CartSeriesView | null>(null);
  const [options, setOptions] = useState<NoticeTemplateOption[]>([]);
  const [drafts, setDrafts] = useState<StepDraft[]>([]);
  const [saved, setSaved] = useState("[]");
  const [busy, setBusy] = useState(false);
  useReportDirty("cart-series", JSON.stringify(drafts) !== saved);

  const show = useCallback((next: CartSeriesView) => {
    const rows = toDrafts(next.steps);
    setView(next);
    setDrafts(rows);
    setSaved(JSON.stringify(rows));
  }, []);
  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch(URL, { cache: "no-store" });
    const data = res.ok ? ((await res.json()) as CartSeriesView) : null;
    if (!data?.enabled) return res;
    show(data);
    const templates = await authFetch("/api/commerce/notice-templates", { cache: "no-store" });
    if (templates.ok) setOptions(((await templates.json()) as { templates: NoticeTemplatesView }).templates.options.filter((o) => o.category === "MARKETING"));
    return templates;
  }, [show]));

  const save = async () => {
    const body = toSteps(drafts);
    if (!body) return void toast.error(t("errors.invalid"));
    setBusy(true);
    const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => null)) as (CartSeriesView & { reason?: string }) | null;
    if (!res?.ok || !data?.enabled)
      return void toast.error(t(SAVE_ERRORS[data?.reason ?? ""] ?? "errors.invalid"));
    show(data);
    toast.success(t("saved"));
  };

  if (!view?.enabled) return failed ? <LoadFailedCard title={t("title")} onRetry={() => void load()} /> : null;
  return <CartSeriesForm view={view} drafts={drafts} options={options} canEdit={canEdit} busy={busy} onChange={setDrafts} onSave={() => void save()} />;
}

export function CartSeriesForm({ view, drafts, options, canEdit, busy, onChange, onSave }: {
  view: CartSeriesView; drafts: StepDraft[]; options: NoticeTemplateOption[]; canEdit: boolean; busy: boolean;
  onChange: (drafts: StepDraft[]) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.cartSeries");
  const set = (i: number, patch: Partial<StepDraft>) => onChange(drafts.map((d, at) => (at === i ? { ...d, ...patch } : d)));
  const count = (step: number, ...statuses: string[]) =>
    (view.stats ?? []).filter((s) => s.step === step && statuses.includes(s.status)).reduce((sum, s) => sum + s.count, 0);

  return (
    <Card id="cart-series">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("help")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {view.first_delay_minutes === null ? (
          <p role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {t("firstDelayOff")}
          </p>
        ) : <p className="text-sm text-muted-foreground">{t("firstDelay", { minutes: view.first_delay_minutes })}</p>}

        {drafts.map((d, i) => {
          const listed = !d.template || options.some((o) => `${o.name}|${o.language}` === d.template);
          const [sent, notSent, review] = [count(i + 1, "sent"), count(i + 1, "skipped", "failed"), count(i + 1, "outcome_unknown")];
          return (
            <fieldset key={i} className="space-y-3 rounded-lg border p-3" data-cart-step={i + 1}>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">{t("step", { number: i + 1 })}</h3>
                {canEdit && i === drafts.length - 1 && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => onChange(drafts.slice(0, -1))}>
                    <Trash2 className="size-4" aria-hidden /> {t("removeStep")}
                  </Button>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {i > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor={`cs-wait-${i}`}>{t("waitAfter")}</Label>
                    <Input id={`cs-wait-${i}`} inputMode="decimal" value={d.waitHours} disabled={!canEdit} onChange={(e) => set(i, { waitHours: e.target.value })} />
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor={`cs-template-${i}`}>{t("template")}</Label>
                  <OptionSelect id={`cs-template-${i}`} value={d.template} disabled={!canEdit} onValueChange={(v) => set(i, { template: v })} placeholder={t("template")}
                    options={[...(listed ? [] : [{ value: d.template, label: d.template.replaceAll("|", " · ") }]),
                      ...options.map((o) => ({ value: `${o.name}|${o.language}`, label: `${o.name} (${o.language})` }))]} />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id={`cs-coupon-${i}`} checked={d.coupon} disabled={!canEdit} onCheckedChange={(v) => set(i, { coupon: v === true })} />
                <Label htmlFor={`cs-coupon-${i}`} className="text-sm font-medium">{t("addCoupon")}</Label>
              </div>
              {d.coupon && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={`cs-percent-${i}`}>{t("percent")}</Label>
                    <Input id={`cs-percent-${i}`} inputMode="decimal" value={d.percent} disabled={!canEdit} onChange={(e) => set(i, { percent: e.target.value })} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`cs-hours-${i}`}>{t("validHours")}</Label>
                    <Input id={`cs-hours-${i}`} inputMode="numeric" value={d.validHours} disabled={!canEdit} onChange={(e) => set(i, { validHours: e.target.value })} />
                  </div>
                </div>
              )}
              {sent + notSent + review > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t("statsSent", { count: sent })} · {t("statsNotSent", { count: notSent })}
                  {review > 0 && <> · <span className="text-destructive">{t("statsReview", { count: review })}</span></>}
                </p>
              )}
            </fieldset>
          );
        })}

        <p className="text-xs text-muted-foreground">{t("variablesHelp")}</p>
        <p className="text-xs text-muted-foreground">{t("linkNote")}</p>
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={drafts.length >= CART_SERIES_MAX_STEPS} data-add-step
              onClick={() => onChange([...drafts, newStep(drafts.length === 0)])}>
              <Plus className="size-4" aria-hidden /> {t("addStep")}
            </Button>
            <Button type="button" onClick={onSave} disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
