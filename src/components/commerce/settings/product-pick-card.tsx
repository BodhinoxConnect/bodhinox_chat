"use client";

/**
 * Commerce → Settings → Marketing (backlog 357): the automatic message with a recommended product. Renders nothing while
 * PRODUCT_PICKS_ENABLED is off. Admins edit; agents read (the API and RLS enforce the same rule).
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
import { PICK_LIMITS as LIMITS, type PickMessageInput, type PickMessageView } from "@/lib/commerce/product-picks-config";
import { LoadFailedCard, useCardLoad } from "./card-load";
import { useReportDirty } from "./section-dirty";

const URL = "/api/commerce/marketing-settings/product-picks";
const NO_TEMPLATE = "none";
const SAVE_ERRORS: Record<string, string> = { template: "errors.template", template_variables: "errors.templateVariables", needs_shop: "errors.needsShop" };

type View = Extract<PickMessageView, { available: true }>;
/** As typed: the days are text until they are saved. `template` is "name|language", or "none". */
export interface PickDraft { enabled: boolean; days: string; template: string }

export const toPickDraft = (view: View): PickDraft => ({
  enabled: view.enabled, days: String(view.gap_days), template: view.template ? `${view.template.name}|${view.template.language}` : NO_TEMPLATE,
});

/** The body to save, or the message to show when something is missing or out of range. */
export function toPickInput(draft: PickDraft): PickMessageInput | "errors.invalid" | "errors.template" {
  const days = draft.days.trim() ? Number(draft.days) : NaN;
  if (!Number.isInteger(days) || days < LIMITS.gapMin || days > LIMITS.gapMax) return "errors.invalid";
  const at = draft.template.lastIndexOf("|"); // a language never holds one
  if (draft.enabled && at < 1) return "errors.template";
  return { enabled: draft.enabled, gap_days: days, template: at < 1 ? null : { name: draft.template.slice(0, at), language: draft.template.slice(at + 1) } };
}

/** What the fields show after a save: the saved values, or what was typed while it ran (then it is still unsaved). */
export const draftAfterSave = (now: PickDraft | null, sent: PickDraft, saved: View): PickDraft =>
  (now && JSON.stringify(now) !== JSON.stringify(sent) ? now : toPickDraft(saved));

export function ProductPickCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.productPicks");
  const [view, setView] = useState<View | null>(null);
  const [options, setOptions] = useState<NoticeTemplateOption[]>([]);
  const [draft, setDraft] = useState<PickDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useReportDirty("product-picks", view !== null && JSON.stringify(draft) !== JSON.stringify(toPickDraft(view)));

  const show = useCallback((next: View) => {
    setView(next);
    setDraft(toPickDraft(next));
  }, []);
  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch(URL, { cache: "no-store" });
    const data = res.ok ? ((await res.json()) as PickMessageView) : null;
    if (!data?.available) return res;
    show(data);
    const templates = await authFetch("/api/commerce/notice-templates", { cache: "no-store" });
    if (templates.ok) setOptions(((await templates.json()) as { templates: NoticeTemplatesView }).templates.options.filter((o) => o.category === "MARKETING"));
    return templates;
  }, [show]));

  if (!view || !draft) return failed ? <LoadFailedCard title={t("title")} onRetry={() => void load()} /> : null;
  const save = async () => {
    const body = toPickInput(draft);
    if (typeof body === "string") return void toast.error(t(body, { min: LIMITS.gapMin, max: LIMITS.gapMax }));
    setBusy(true);
    const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => null)) as (PickMessageView & { reason?: string }) | null;
    if (!res?.ok || !data?.available) {
      const key = SAVE_ERRORS[data?.reason ?? ""];
      return void toast.error(key ? t(key) : t("errors.saveFailed"));
    }
    setView(data);
    setDraft((now) => draftAfterSave(now, draft, data));
    toast.success(t("saved"));
  };
  return <ProductPickForm view={view} draft={draft} options={options} canEdit={canEdit} busy={busy} onChange={setDraft} onSave={() => void save()} />;
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {children}
    </p>
  );
}

export function ProductPickForm({ view, draft, options, canEdit, busy, onChange, onSave }: {
  view: View; draft: PickDraft; options: NoticeTemplateOption[]; canEdit: boolean; busy: boolean;
  onChange: (draft: PickDraft) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.productPicks");
  const set = (patch: Partial<PickDraft>) => onChange({ ...draft, ...patch });
  const count = (...statuses: string[]) => view.stats.filter((s) => statuses.includes(s.status)).reduce((sum, s) => sum + s.count, 0);
  const [sent, notSent, review] = [count("sent"), count("skipped", "failed"), count("outcome_unknown")];
  const listed = draft.template === NO_TEMPLATE || options.some((o) => `${o.name}|${o.language}` === draft.template);
  const unusable = draft.enabled && draft.template !== NO_TEMPLATE && draft.template === toPickDraft(view).template && !view.template_usable;

  return (
    <Card id="product-picks">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("help")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {draft.enabled && !view.shop_open && <Notice>{t("errors.needsShop")}</Notice>}
        <div className="flex items-center gap-2">
          <Checkbox id="pp-enabled" checked={draft.enabled} disabled={!canEdit} onCheckedChange={(v) => set({ enabled: v === true })} />
          <Label htmlFor="pp-enabled" className="text-sm font-medium">{t("enabled")}</Label>
        </div>
        <div className="grid items-end gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="pp-days">{t("gapDays", { min: LIMITS.gapMin, max: LIMITS.gapMax })}</Label>
            <Input id="pp-days" inputMode="numeric" value={draft.days} disabled={!canEdit} onChange={(e) => set({ days: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="pp-template">{t("template")}</Label>
            <OptionSelect id="pp-template" value={draft.template} disabled={!canEdit} onValueChange={(v) => set({ template: v })} placeholder={t("template")}
              options={[{ value: NO_TEMPLATE, label: t("noTemplate") },
                ...(listed ? [] : [{ value: draft.template, label: draft.template.replaceAll("|", " · ") }]),
                ...options.map((o) => ({ value: `${o.name}|${o.language}`, label: `${o.name} (${o.language})` }))]} />
          </div>
        </div>
        {unusable && <Notice>{t("templateNotUsable")}</Notice>}
        {sent + notSent + review > 0 && (
          <p className="text-xs text-muted-foreground">
            {t("statsSent", { count: sent })} · {t("statsNotSent", { count: notSent })}
            {review > 0 && <> · <span className="text-destructive">{t("statsReview", { count: review })}</span></>}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t("choice")}</p>
        <p className="text-xs text-muted-foreground">{t("rules", { days: LIMITS.afterOrderDays })}</p>
        <p className="text-xs text-muted-foreground">{t("variablesHelp", { name: "{{1}}", product: "{{2}}", link: "{{3}}" })}</p>
        {canEdit && (
          <Button type="button" onClick={onSave} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
