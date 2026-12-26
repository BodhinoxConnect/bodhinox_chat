"use client";

/**
 * Commerce → Settings → Marketing (ie-f): "pay now instead of cash on delivery" and reminders for unpaid payment links. Each half
 * shows only while its switch is on; with both off the API answers 404 and nothing renders. Admins edit; agents read (the API and
 * RLS enforce the same rule).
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
import { OptionSelect } from "@/components/ui/option-select";
import { COD_PREPAID_LIMITS as OFFER, REMINDER_LIMITS as REMIND } from "@/lib/payments/nudge-flags";
import type { NudgeTemplate, PaymentNudgeInput, PaymentNudgeView } from "@/lib/payments/nudge-settings";
import { useReportDirty } from "./section-dirty";

const URL = "/api/commerce/marketing-settings/payment-nudges";
const NO_TEMPLATE = "none";
const SAVE_ERRORS: Record<string, string> = { invalid: "errors.invalid", template_not_found: "errors.template", wrong_category: "errors.wrongCategory", unavailable: "errors.unavailable" };

/** The text for a refused save. Only the server's own codes explain it; no answer, 403, 429 or 500 is "try again". */
export const saveErrorKey = (code: string | undefined): string => SAVE_ERRORS[code ?? ""] ?? "errors.failed";

/** As typed: numbers are text until they are saved. A template is "name|language", or "none"; an empty `gap2` = one reminder. */
export interface NudgesDraft {
  offer: boolean; percent: string; validHours: string; offerTemplate: string;
  remind: boolean; gap1: string; gap2: string; remindTemplate: string;
  /** "Also on Instagram"; undefined while the deployment does not offer it. */
  instagram?: boolean;
}

const templateKey = (template: NudgeTemplate | null) => (template ? `${template.name}|${template.language}` : NO_TEMPLATE);
const templateOf = (key: string): NudgeTemplate | null => {
  const at = key.lastIndexOf("|"); // a language never holds one
  return at < 1 ? null : { name: key.slice(0, at), language: key.slice(at + 1) };
};

export const toNudgesDraft = (view: PaymentNudgeView): NudgesDraft => ({
  offer: view.cod_prepaid.enabled, percent: String(view.cod_prepaid.percent_bps / 100), validHours: String(view.cod_prepaid.valid_hours),
  offerTemplate: templateKey(view.cod_prepaid.template),
  remind: view.reminders.enabled, gap1: String(view.reminders.gap1_minutes / 60),
  gap2: view.reminders.gap2_minutes === null ? "" : String(view.reminders.gap2_minutes / 60), remindTemplate: templateKey(view.reminders.template),
  instagram: view.reminders.instagram,
});

/** The typed number times `factor` as a whole number inside the range, or null. */
const scaled = (text: string, factor: number, min: number, max: number): number | null => {
  const n = text.trim() ? Math.round(Number(text) * factor) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** The body to save (only the halves that are shown), or null when a field is missing or out of range. */
export function toNudgesInput(draft: NudgesDraft, view: Pick<PaymentNudgeView, "cod_prepaid_available" | "reminders_available">): PaymentNudgeInput | null {
  const input: PaymentNudgeInput = {};
  if (view.cod_prepaid_available) {
    const bps = scaled(draft.percent, 100, OFFER.bpsMin, OFFER.bpsMax);
    const hours = Number.isInteger(Number(draft.validHours)) ? scaled(draft.validHours, 1, OFFER.hoursMin, OFFER.hoursMax) : null;
    if (bps === null || hours === null) return null;
    input.cod_prepaid = { enabled: draft.offer, percent_bps: bps, valid_hours: hours, template: templateOf(draft.offerTemplate) };
  }
  if (view.reminders_available) {
    const gap = (text: string) => scaled(text, 60, REMIND.gapMinMinutes, REMIND.gapMaxMinutes);
    const [gap1, gap2] = [gap(draft.gap1), draft.gap2.trim() ? gap(draft.gap2) : null];
    if (gap1 === null || (draft.gap2.trim() && gap2 === null)) return null;
    input.reminders = { enabled: draft.remind, gap1_minutes: gap1, gap2_minutes: gap2, template: templateOf(draft.remindTemplate),
      ...(draft.instagram === undefined ? {} : { instagram: draft.instagram }) };
  }
  return input;
}

export function PaymentNudgesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.paymentNudges");
  const [view, setView] = useState<PaymentNudgeView | null>(null);
  const [draft, setDraft] = useState<NudgesDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useReportDirty("payment-nudges", view !== null && JSON.stringify(draft) !== JSON.stringify(toNudgesDraft(view)));

  const show = (next: PaymentNudgeView) => {
    setView(next);
    setDraft(toNudgesDraft(next));
  };
  useEffect(() => {
    void (async () => {
      const res = await authFetch(URL, { cache: "no-store" });
      if (res.ok) show((await res.json()) as PaymentNudgeView);
    })().catch(() => undefined);
  }, []);

  if (!view || !draft) return null;
  const save = async () => {
    const body = toNudgesInput(draft, view);
    if (!body) return void toast.error(t("errors.invalid"));
    setBusy(true);
    const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => null)) as (PaymentNudgeView & { code?: string }) | null;
    if (!res?.ok || !data) return void toast.error(t(saveErrorKey(data?.code)));
    show(data);
    toast.success(t("saved"));
  };
  return <PaymentNudgesForm view={view} draft={draft} canEdit={canEdit} busy={busy} onChange={setDraft} onSave={() => void save()} />;
}

export function PaymentNudgesForm({ view, draft, canEdit, busy, onChange, onSave }: {
  view: PaymentNudgeView; draft: NudgesDraft; canEdit: boolean; busy: boolean; onChange: (draft: NudgesDraft) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.paymentNudges");
  const set = (patch: Partial<NudgesDraft>) => onChange({ ...draft, ...patch });
  const templates = (category: "UTILITY" | "MARKETING", current: string) => {
    const listed = view.options.filter((o) => o.category === category).map((o) => ({ value: `${o.name}|${o.language}`, label: `${o.name} (${o.language})` }));
    const known = current === NO_TEMPLATE || listed.some((o) => o.value === current);
    return [{ value: NO_TEMPLATE, label: t("noTemplate") }, ...(known ? [] : [{ value: current, label: current.replaceAll("|", " · ") }]), ...listed];
  };

  return (
    <Card id="payment-nudges">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("help")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {!view.provider_connected && (
          <p role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {t("noProvider")}
          </p>
        )}
        {view.cod_prepaid_available && (
          <section className="space-y-3">
            <div className="flex items-center gap-2">
              <Checkbox id="pn-offer" checked={draft.offer} disabled={!canEdit} onCheckedChange={(v) => set({ offer: v === true })} />
              <Label htmlFor="pn-offer" className="text-sm font-medium">{t("offer.title")}</Label>
            </div>
            <p className="text-sm text-muted-foreground">{t("offer.help")}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="pn-percent">{t("offer.percent")}</Label>
                <Input id="pn-percent" aria-describedby="pn-percent-range" inputMode="decimal" value={draft.percent} disabled={!canEdit} onChange={(e) => set({ percent: e.target.value })} />
                <p id="pn-percent-range" className="text-xs text-muted-foreground">{t("range", { min: OFFER.bpsMin / 100, max: OFFER.bpsMax / 100 })}</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="pn-hours">{t("offer.validHours")}</Label>
                <Input id="pn-hours" aria-describedby="pn-hours-range" inputMode="numeric" value={draft.validHours} disabled={!canEdit} onChange={(e) => set({ validHours: e.target.value })} />
                <p id="pn-hours-range" className="text-xs text-muted-foreground">{t("range", { min: OFFER.hoursMin, max: OFFER.hoursMax })}</p>
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="pn-offer-template">{t("offer.template")}</Label>
              <OptionSelect id="pn-offer-template" value={draft.offerTemplate} disabled={!canEdit} onValueChange={(v) => set({ offerTemplate: v })}
                placeholder={t("offer.template")} options={templates("MARKETING", draft.offerTemplate)} />
              <p className="text-xs text-muted-foreground">
                {t("offer.variables", { name: "{{1}}", order: "{{2}}", save: "{{3}}", amount: "{{4}}", link: "{{5}}" })}
              </p>
            </div>
            <p className="text-xs text-muted-foreground">{t("offer.courier")}</p>
          </section>
        )}
        {view.reminders_available && (
          <section className={view.cod_prepaid_available ? "space-y-3 border-t pt-4" : "space-y-3"}>
            <div className="flex items-center gap-2">
              <Checkbox id="pn-remind" checked={draft.remind} disabled={!canEdit} onCheckedChange={(v) => set({ remind: v === true })} />
              <Label htmlFor="pn-remind" className="text-sm font-medium">{t("reminders.title")}</Label>
            </div>
            <p className="text-sm text-muted-foreground">{t("reminders.help")}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="pn-gap1">{t("reminders.gap1")}</Label>
                <Input id="pn-gap1" aria-describedby="pn-gap1-range" inputMode="decimal" value={draft.gap1} disabled={!canEdit} onChange={(e) => set({ gap1: e.target.value })} />
                <p id="pn-gap1-range" className="text-xs text-muted-foreground">{t("range", { min: REMIND.gapMinMinutes / 60, max: REMIND.gapMaxMinutes / 60 })}</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="pn-gap2">{t("reminders.gap2")}</Label>
                <Input id="pn-gap2" aria-describedby="pn-gap2-range" inputMode="decimal" value={draft.gap2} disabled={!canEdit} onChange={(e) => set({ gap2: e.target.value })} />
                <p id="pn-gap2-range" className="text-xs text-muted-foreground">{t("range", { min: REMIND.gapMinMinutes / 60, max: REMIND.gapMaxMinutes / 60 })}</p>
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="pn-remind-template">{t("reminders.template")}</Label>
              <OptionSelect id="pn-remind-template" value={draft.remindTemplate} disabled={!canEdit} onValueChange={(v) => set({ remindTemplate: v })}
                placeholder={t("reminders.template")} options={templates("UTILITY", draft.remindTemplate)} />
              <p className="text-xs text-muted-foreground">
                {t("reminders.variables", { name: "{{1}}", about: "{{2}}", amount: "{{3}}", link: "{{4}}" })}
              </p>
            </div>
            <p className="text-xs text-muted-foreground">{t("reminders.stops")}</p>
            {draft.instagram !== undefined && (
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Checkbox id="pn-instagram" aria-describedby="pn-instagram-help" checked={draft.instagram} disabled={!canEdit} onCheckedChange={(v) => set({ instagram: v === true })} />
                  <Label htmlFor="pn-instagram" className="text-sm font-medium">{t("reminders.instagram")}</Label>
                </div>
                <p id="pn-instagram-help" className="text-xs text-muted-foreground">{t("reminders.instagramHelp")}</p>
              </div>
            )}
          </section>
        )}
        {canEdit && (
          <Button type="button" onClick={onSave} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
