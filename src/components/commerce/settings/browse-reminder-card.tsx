"use client";

/**
 * Commerce → Settings → Marketing, browse reminders (v1.4-b): one message to a signed-in shop buyer who looked at products and added
 * nothing. Renders nothing while BROWSE_REMINDER_ENABLED is off. Admins edit; agents read (the API and RLS enforce the same rule).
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
import { BROWSE_LIMITS, type BrowseSettingsInput, type BrowseSettingsView } from "@/lib/commerce/browse-reminder-config";
import type { NoticeTemplateOption, NoticeTemplatesView } from "@/lib/commerce/notice-templates";
import { LoadFailedCard, useCardLoad } from "./card-load";
import { useReportDirty } from "./section-dirty";

const URL = "/api/commerce/marketing-settings/browse-reminder";
const NO_TEMPLATE = "none";
const SAVE_ERRORS: Record<string, string> = { template: "errors.template", template_variables: "errors.variables" };

type View = Extract<BrowseSettingsView, { available: true }>;
/** As typed: the wait is text until it is saved. `template` is "name|language", or "none". */
export interface BrowseDraft { enabled: boolean; wait: string; template: string }

export const toBrowseDraft = (view: View): BrowseDraft => ({
  enabled: view.enabled, wait: String(view.delay_minutes), template: view.template_name ? `${view.template_name}|${view.language}` : NO_TEMPLATE,
});

/** The body to save; null when the wait is missing or out of range. */
export function toBrowseInput(draft: BrowseDraft): BrowseSettingsInput | null {
  const wait = draft.wait.trim() ? Number(draft.wait) : NaN;
  if (!Number.isInteger(wait) || wait < BROWSE_LIMITS.delayMin || wait > BROWSE_LIMITS.delayMax) return null;
  const at = draft.template.lastIndexOf("|"); // a language never holds one
  return { enabled: draft.enabled, delay_minutes: wait, template: at < 1 ? null : { name: draft.template.slice(0, at), language: draft.template.slice(at + 1) } };
}

export function BrowseReminderCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.browseReminder");
  const [view, setView] = useState<View | null>(null);
  const [options, setOptions] = useState<NoticeTemplateOption[]>([]);
  const [draft, setDraft] = useState<BrowseDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useReportDirty("browse-reminder", view !== null && JSON.stringify(draft) !== JSON.stringify(toBrowseDraft(view)));

  const show = useCallback((next: View) => {
    setView(next);
    setDraft(toBrowseDraft(next));
  }, []);
  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch(URL, { cache: "no-store" });
    const data = res.ok ? ((await res.json()) as BrowseSettingsView) : null;
    if (!data?.available) return res;
    show(data);
    const templates = await authFetch("/api/commerce/notice-templates", { cache: "no-store" });
    if (templates.ok) setOptions(((await templates.json()) as { templates: NoticeTemplatesView }).templates.options.filter((o) => o.category === "MARKETING"));
    return templates;
  }, [show]));

  if (!view || !draft) return failed ? <LoadFailedCard title={t("title")} onRetry={() => void load()} /> : null;
  const save = async () => {
    const body = toBrowseInput(draft);
    if (!body) return void toast.error(t("errors.invalid"));
    setBusy(true);
    const res = await authFetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => null)) as (BrowseSettingsView & { reason?: string }) | null;
    if (!res?.ok || !data?.available) return void toast.error(t(SAVE_ERRORS[data?.reason ?? ""] ?? "errors.invalid"));
    show(data);
    toast.success(t("saved"));
  };
  return <BrowseReminderForm view={view} draft={draft} options={options} canEdit={canEdit} busy={busy} onChange={setDraft} onSave={() => void save()} />;
}

export function BrowseReminderForm({ view, draft, options, canEdit, busy, onChange, onSave }: {
  view: View; draft: BrowseDraft; options: NoticeTemplateOption[]; canEdit: boolean; busy: boolean;
  onChange: (draft: BrowseDraft) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.browseReminder");
  const count = (...statuses: string[]) => view.stats.filter((s) => statuses.includes(s.status)).reduce((sum, s) => sum + s.count, 0);
  const [sent, notSent, review] = [count("sent"), count("skipped", "failed"), count("outcome_unknown")];
  const listed = draft.template === NO_TEMPLATE || options.some((o) => `${o.name}|${o.language}` === draft.template);
  const isSaved = draft.template === toBrowseDraft(view).template;
  const warning = !draft.enabled ? null : draft.template === NO_TEMPLATE ? "noTemplateWarning" : isSaved && !view.template_usable ? "templateNotUsable" : null;

  return (
    <Card id="browse-reminder">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("help")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-2">
          <Checkbox id="br-enabled" checked={draft.enabled} disabled={!canEdit} onCheckedChange={(v) => onChange({ ...draft, enabled: v === true })} />
          <Label htmlFor="br-enabled" className="text-sm font-medium">{t("enabled")}</Label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="br-wait">{t("wait", { min: BROWSE_LIMITS.delayMin, max: BROWSE_LIMITS.delayMax })}</Label>
            <Input id="br-wait" inputMode="numeric" value={draft.wait} disabled={!canEdit} onChange={(e) => onChange({ ...draft, wait: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="br-template">{t("template")}</Label>
            <OptionSelect id="br-template" value={draft.template} disabled={!canEdit} onValueChange={(v) => onChange({ ...draft, template: v })} placeholder={t("template")}
              options={[{ value: NO_TEMPLATE, label: t("noTemplate") },
                ...(listed ? [] : [{ value: draft.template, label: draft.template.replaceAll("|", " · ") }]),
                ...options.map((o) => ({ value: `${o.name}|${o.language}`, label: `${o.name} (${o.language})` }))]} />
          </div>
        </div>
        {warning && (
          <p role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {t(warning)}
          </p>
        )}
        {sent + notSent + review > 0 && (
          <p className="text-xs text-muted-foreground">
            {t("statsSent", { count: sent })} · {t("statsNotSent", { count: notSent })}
            {review > 0 && <> · <span className="text-destructive">{t("statsReview", { count: review })}</span></>}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t("rules")}</p>
        <p className="text-xs text-muted-foreground">{t("variablesHelp")}</p>
        {canEdit && (
          <Button type="button" onClick={onSave} disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
