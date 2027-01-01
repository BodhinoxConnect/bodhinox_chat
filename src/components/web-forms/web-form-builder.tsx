"use client";

// v2.4-f: the web form editor (/forms/web/<id>): Build | Settings | Responses. It reuses the WhatsApp
// form editor's field editor, preview and helpers (the same FormDefinition and validation), but saves to
// /api/web-forms. Members see it read-only; admins edit (the API and RLS enforce the same rule).

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ArrowDown, ChevronLeft, ArrowUp, Copy, Loader2, Plus, Save, Trash2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { emailToolsUiEnabled } from "@/lib/integrations/email-tools/config";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { readableCode } from "@/lib/readable-code";
import { cn } from "@/lib/utils";
import { useCustomFields } from "@/components/flows/forms/use-pickers";
import { MediaPicker } from "@/components/inbox/media-library/media-picker";
import { AFTER_SUBMIT_TYPES, AFTER_URL_MAX, afterSubmitUrl, type AfterSubmit } from "@/lib/web-forms/after-submit";
import { FieldErrors } from "@/components/forms/field-editor";
import { FormAlertsCard } from "@/components/forms/form-alerts-card";
import { FormPreview } from "@/components/forms/form-preview";
import { QuestionList } from "@/components/forms/question-list";
import {
  canAddScreen, dropIndexedErrors, errorsByPath, formatAnswer, moveItem, newField, newScreen, optionTitles, unplacedErrors,
} from "@/components/forms/form-editing";
import { FORM_LIMITS, isInputField, validateFormDefinition } from "@/lib/whatsapp/forms/definition";
import type { FormDefinition, FormFieldType, FormScreen } from "@/lib/whatsapp/forms/types";
import {
  listWebFormResponses, updateWebForm, type ApiError, type WebForm, type WebFormDraftRow, type WebFormStatus,
} from "./web-form-api";

const STATUS_COLORS: Record<WebFormStatus, string> = {
  draft: "bg-muted text-muted-foreground",
  live: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
  closed: "bg-muted text-muted-foreground",
};

export function WebFormStatusBadge({ status }: { status: WebFormStatus }) {
  const t = useTranslations("WebForms.status");
  return (
    <Badge variant="outline" className={cn("shrink-0 rounded-full border-transparent px-2.5 text-xs font-medium", STATUS_COLORS[status])}>
      {t(status)}
    </Badge>
  );
}

interface Draft {
  name: string;
  definition: FormDefinition;
  status: WebFormStatus;
  reminder_enabled: boolean;
  reminder_after_minutes: number;
  reminder_text: string;
  after_submit: AfterSubmit;
  /** v2.4-g: only with NEXT_PUBLIC_EMAIL_TOOLS_ENABLED. */
  email_tool_email_field?: string | null;
  email_tool_consent_field?: string | null;
}

const draftOf = (form: WebForm): Draft => ({
  name: form.name,
  definition: form.definition,
  status: form.status,
  reminder_enabled: form.reminder_enabled,
  reminder_after_minutes: form.reminder_after_minutes,
  reminder_text: form.reminder_text ?? "",
  after_submit: form.after_submit,
  ...(emailToolsUiEnabled() ? { email_tool_email_field: form.email_tool_email_field ?? null, email_tool_consent_field: form.email_tool_consent_field ?? null } : {}),
});

const NO_FIELD = "__none";
/** v2.4-g: the form's fields of one type, for the "Send to Mailchimp" choices. */
export const fieldsOfType = (definition: FormDefinition, type: "email" | "opt_in") =>
  definition.screens.flatMap((s) => s.fields).filter((f) => f.type === type);
const keepField = (definition: FormDefinition, id: string | null | undefined, type: "email" | "opt_in") =>
  id && fieldsOfType(definition, type).some((f) => f.id === id) ? id : null;

const EMPTY_AFTER: { [T in AfterSubmit["type"]]: Extract<AfterSubmit, { type: T }> } = {
  message: { type: "message" }, url: { type: "url", url: "" }, file: { type: "file", media_id: null, filename: null },
};

/** Backlog 189: what is wrong with the "After submitting" choice, as a message key, or null. */
export const afterSubmitProblem = (after: AfterSubmit): "afterUrlInvalid" | "afterFileMissing" | null =>
  after.type === "url" && !afterSubmitUrl(after.url) ? "afterUrlInvalid" : after.type === "file" && !after.media_id ? "afterFileMissing" : null;

/** Backlog 189: the message only, a web address or a file of the media library. `saved` comes back when its choice is picked again. */
export function AfterSubmitFields({ value, saved, onChange, readOnly, errors }: {
  value: AfterSubmit; saved: AfterSubmit; onChange: (next: AfterSubmit) => void; readOnly: boolean; errors: string[];
}) {
  const t = useTranslations("WebForms.builder");
  const [picking, setPicking] = useState(false);
  const described = errors.length ? "wf-after-hint wf-after-error" : "wf-after-hint";
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor="wf-after">{t("after")}</Label>
        <OptionSelect id="wf-after" value={value.type} disabled={readOnly}
          options={AFTER_SUBMIT_TYPES.map((type) => ({ value: type, label: t(`afterOptions.${type}`) }))}
          onValueChange={(type) => onChange(saved.type === type ? saved : EMPTY_AFTER[type as AfterSubmit["type"]])} />
      </div>
      {value.type === "url" && (
        <div className="space-y-1.5">
          <Label htmlFor="wf-after-url">{t("afterUrl")}</Label>
          <Input id="wf-after-url" type="url" inputMode="url" placeholder="https://" maxLength={AFTER_URL_MAX} value={value.url} readOnly={readOnly}
            aria-invalid={errors.length > 0} aria-describedby={described} onChange={(e) => onChange({ type: "url", url: e.target.value })} className="bg-muted" />
          <p id="wf-after-hint" className="text-xs text-muted-foreground">{t("afterUrlHint")}</p>
        </div>
      )}
      {value.type === "file" && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {value.filename && <span className="min-w-0 max-w-full text-sm break-words text-foreground">{value.filename}</span>}
            {!readOnly && (
              <Button type="button" size="sm" variant="outline" aria-describedby={described} onClick={() => setPicking(true)}>
                {t(value.media_id ? "afterChangeFile" : "afterChooseFile")}
              </Button>
            )}
          </div>
          {value === saved && !value.filename && <p className="text-xs text-destructive">{t("afterFileGone")}</p>}
          <p id="wf-after-hint" className="text-xs text-muted-foreground">{t("afterFileHint")}</p>
          {!readOnly && (
            <MediaPicker open={picking} onOpenChange={setPicking} initialKind="all"
              onPick={(file) => onChange({ type: "file", media_id: file.id, filename: file.filename })} />
          )}
        </div>
      )}
      <FieldErrors id="wf-after-error" messages={errors} />
    </div>
  );
}

export function WebFormBuilder({ initialForm, url, canManage, initialTab = "build" }: { initialForm: WebForm; url: string; canManage: boolean; initialTab?: "build" | "responses" }) {
  const t = useTranslations("WebForms.builder");
  const ts = useTranslations("WebForms.settings");
  const tst = useTranslations("WebForms.status");
  const tf = useTranslations("Forms.builder");
  const tType = useTranslations("Forms.fieldTypes");
  const customFields = useCustomFields();

  const [form, setForm] = useState(initialForm);
  const [draft, setDraft] = useState<Draft>(() => draftOf(initialForm));
  const [screenIndex, setScreenIndex] = useState(0);
  const [errors, setErrors] = useState<ApiError[]>([]);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"build" | "settings" | "responses">(initialTab);

  const readOnly = !canManage;
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(draftOf(form)), [draft, form]);
  const errorMap = useMemo(() => errorsByPath(errors), [errors]);
  const screens = draft.definition.screens;
  const current = Math.min(screenIndex, screens.length - 1);
  const screen = screens[current];
  const screenPath = `screens.${current}`;
  const screenErr = (key: string) => errorMap.get(`${screenPath}.${key}`) ?? [];

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const setDefinition = (update: (d: FormDefinition) => FormDefinition) => setDraft((d) => ({ ...d, definition: update(d.definition) }));
  const updateScreen = (index: number, patch: Partial<FormScreen>) =>
    setDefinition((def) => ({ ...def, screens: def.screens.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));

  const createField = (type: FormFieldType) =>
    newField(draft.definition, type, { label: tType(type), option: (n) => tf("optionN", { n }) });
  function addScreen() {
    const next = newScreen(draft.definition, { title: tf("newScreenTitle"), button: tf("newScreenButton") });
    setDefinition((def) => ({ ...def, screens: [...def.screens, next] }));
    setScreenIndex(screens.length);
  }
  function removeScreen(index: number) {
    setDefinition((def) => ({ ...def, screens: def.screens.filter((_, i) => i !== index) }));
    setErrors(dropIndexedErrors);
    setScreenIndex((i) => Math.max(0, i >= index ? i - 1 : i));
  }
  function moveScreen(index: number, delta: -1 | 1) {
    setDefinition((def) => ({ ...def, screens: moveItem(def.screens, index, index + delta) }));
    setErrors(dropIndexedErrors);
    setScreenIndex(index + delta);
  }

  async function save() {
    const local = validateFormDefinition(draft.definition);
    const extra: ApiError[] = [];
    if (!draft.name.trim()) extra.push({ path: "name", message: t("nameRequired") });
    if (draft.reminder_enabled && !draft.reminder_text.trim()) extra.push({ path: "reminder_text", message: ts("reminderTextRequired") });
    // Checked and sent only when changed: a file that is gone never stops another change.
    const afterChanged = draft.after_submit !== form.after_submit;
    const after = afterChanged ? afterSubmitProblem(draft.after_submit) : null;
    if (after) extra.push({ path: "after_submit", message: t(after) });
    if (!local.ok || extra.length) {
      setErrors([...extra, ...(local.ok ? [] : local.errors)]);
      // Its error shows only at the field, on this tab.
      if (after && extra.length === 1) setTab("build");
      toast.error(t("fixErrors"));
      return;
    }
    setBusy(true);
    try {
      const result = await updateWebForm(form.id, {
        name: draft.name.trim(),
        definition: local.definition,
        status: draft.status,
        reminder_enabled: draft.reminder_enabled,
        reminder_after_minutes: draft.reminder_after_minutes,
        reminder_text: draft.reminder_text.trim() || null,
        ...(afterChanged && { after_submit: draft.after_submit }),
        // A chosen field the form no longer has (or that changed type) is cleared rather than refused.
        ...(emailToolsUiEnabled() ? {
          email_tool_email_field: keepField(local.definition, draft.email_tool_email_field, "email"),
          email_tool_consent_field: keepField(local.definition, draft.email_tool_consent_field, "opt_in"),
        } : {}),
      });
      if (!result.ok) {
        const wrongAfter = result.code === "after_submit_url" ? "afterUrlInvalid" : result.code === "after_submit_file" ? "afterFileRefused" : null;
        setErrors(result.errors.length ? result.errors : wrongAfter ? [{ path: "after_submit", message: t(wrongAfter) }]
          : [{ message: result.code === "reminder_text" ? ts("reminderTextRequired") : t("saveError") }]);
        if (wrongAfter) setTab("build");
        toast.error(t("saveError"));
        return;
      }
      setForm(result.form);
      setDraft(draftOf(result.form));
      setErrors([]);
      toast.success(t("saved"));
    } catch {
      toast.error(t("saveError"));
    } finally {
      setBusy(false);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t("linkCopied"));
    } catch {
      toast.error(t("copyError"));
    }
  }

  return (
    <div data-support-area="webforms.builder" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Link href="/forms/web" className={buttonVariants({ variant: "ghost", size: "icon-sm" })} aria-label={t("back")}>
            <ChevronLeft />
          </Link>
          <h1 className="truncate text-lg font-semibold text-foreground">{form.name}</h1>
          <WebFormStatusBadge status={form.status} />
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void copyLink()}>
            <Copy /> {t("copyLink")}
          </Button>
          {canManage && (
            <Button size="sm" onClick={() => void save()} disabled={busy || !dirty}>
              {busy ? <Loader2 className="animate-spin" /> : <Save />} {t("save")}
            </Button>
          )}
        </div>
      </div>
      <FieldErrors id="web-form-errors" messages={unplacedErrors(errors.filter((e) => e.path !== "after_submit"))} />

      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <TabsList>
          <TabsTrigger value="build">{t("tabBuild")}</TabsTrigger>
          <TabsTrigger value="settings">{t("tabSettings")}</TabsTrigger>
          <TabsTrigger value="responses">{t("tabResponses")}</TabsTrigger>
        </TabsList>

        <TabsContent value="build" className="mt-4">
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
            <div className="space-y-4">
              <section aria-label={t("screens")} className="space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-foreground">{t("screens")}</h2>
                  {!readOnly && (
                    <Button variant="outline" size="sm" onClick={addScreen} disabled={!canAddScreen(draft.definition)}>
                      <Plus /> {tf("addScreen")}
                    </Button>
                  )}
                </div>
                <div className="flex gap-2 overflow-x-auto pb-1" role="tablist">
                  {screens.map((s, i) => (
                    <button key={`${s.id}-${i}`} type="button" role="tab" aria-selected={i === current} onClick={() => setScreenIndex(i)}
                      className={cn("flex shrink-0 items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs",
                        i === current ? "border-primary bg-primary/10 text-foreground" : "border-border bg-card text-muted-foreground hover:bg-muted")}>
                      <span className="font-mono text-[10px] opacity-70">{i + 1}</span>
                      <span className="max-w-[10rem] truncate">{s.title || tf("untitledScreen")}</span>
                    </button>
                  ))}
                </div>
              </section>

              <section className="space-y-3 rounded-xl border border-border bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{tf("screenN", { n: current + 1 })}</h3>
                  {!readOnly && (
                    <div className="flex gap-0.5">
                      <Button variant="ghost" size="icon-xs" aria-label={tf("moveScreenUp")} disabled={current === 0} onClick={() => moveScreen(current, -1)}><ArrowUp /></Button>
                      <Button variant="ghost" size="icon-xs" aria-label={tf("moveScreenDown")} disabled={current === screens.length - 1} onClick={() => moveScreen(current, 1)}><ArrowDown /></Button>
                      <Button variant="ghost" size="icon-xs" aria-label={tf("removeScreen")} disabled={screens.length <= 1} onClick={() => removeScreen(current)} className="text-destructive"><Trash2 /></Button>
                    </div>
                  )}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="wf-screen-title">{tf("screenTitle")}</Label>
                    <Input id="wf-screen-title" value={screen.title} readOnly={readOnly} maxLength={FORM_LIMITS.screenTitleMax}
                      onChange={(e) => updateScreen(current, { title: e.target.value })} className="bg-muted" />
                    <FieldErrors id="wf-screen-title-error" messages={screenErr("title")} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="wf-screen-button">{current === screens.length - 1 ? tf("submitLabel") : tf("nextLabel")}</Label>
                    <Input id="wf-screen-button" value={screen.button_label} readOnly={readOnly} maxLength={FORM_LIMITS.buttonLabelMax}
                      onChange={(e) => updateScreen(current, { button_label: e.target.value })} className="bg-muted" />
                    <FieldErrors id="wf-screen-button-error" messages={screenErr("button_label")} />
                  </div>
                </div>
                <FieldErrors id="wf-screen-errors" messages={[...screenErr("id"), ...screenErr("fields")]} />
              </section>

              <section aria-label={tf("fields")}>
                <QuestionList key={screen.id} fields={screen.fields} path={screenPath} errors={errorMap} readOnly={readOnly}
                  customFields={customFields} createField={createField}
                  onChange={(fields) => updateScreen(current, { fields })}
                  onRestructure={(fields) => { updateScreen(current, { fields }); setErrors(dropIndexedErrors); }} />
              </section>

              <section className="space-y-4 rounded-xl border border-border bg-card p-4">
                <div className="space-y-1.5">
                  <Label htmlFor="wf-success">{tf("successMessage")}</Label>
                  <Textarea id="wf-success" value={draft.definition.success_message ?? ""} readOnly={readOnly} maxLength={FORM_LIMITS.successMessageMax}
                    placeholder={tf("successPlaceholder")} className="min-h-20 bg-muted"
                    onChange={(e) => setDefinition((def) => {
                      const next = { ...def };
                      if (e.target.value) next.success_message = e.target.value;
                      else delete next.success_message;
                      return next;
                    })} />
                  <FieldErrors id="wf-success-error" messages={errorMap.get("success_message") ?? []} />
                </div>
                <AfterSubmitFields value={draft.after_submit} saved={form.after_submit} readOnly={readOnly} errors={errorMap.get("after_submit") ?? []}
                  onChange={(after_submit) => {
                    setDraft((d) => ({ ...d, after_submit }));
                    setErrors((list) => list.filter((e) => e.path !== "after_submit"));
                  }} />
              </section>
            </div>

            <aside aria-label={tf("previewTitle")} className="space-y-2 lg:sticky lg:-top-16 lg:self-start">
              <h2 className="text-sm font-semibold text-foreground">{tf("previewTitle")}</h2>
              <FormPreview definition={draft.definition} screenIndex={current} onScreenChange={setScreenIndex} formName={draft.name} />
            </aside>
          </div>
        </TabsContent>

        {/* Kept while another tab is open: the alerts card holds its own unsaved changes. */}
        <TabsContent value="settings" keepMounted className="mt-4">
          <section className="max-w-xl space-y-5 rounded-xl border border-border bg-card p-4">
            <div className="space-y-1.5">
              <Label htmlFor="wf-name">{ts("name")}</Label>
              <Input id="wf-name" value={draft.name} readOnly={readOnly} maxLength={120} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
              <FieldErrors id="wf-name-error" messages={errorMap.get("name") ?? []} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wf-status">{ts("status")}</Label>
              <OptionSelect id="wf-status" value={draft.status} disabled={readOnly}
                options={(["draft", "live", "closed"] as const).map((s) => ({ value: s, label: tst(s) }))}
                onValueChange={(v) => setDraft((d) => ({ ...d, status: v as WebFormStatus }))} />
              <p className="text-xs text-muted-foreground">{ts("statusHint")}</p>
            </div>
            <div className="flex items-start gap-3">
              <Switch id="wf-reminder" checked={draft.reminder_enabled} disabled={readOnly} className="mt-0.5"
                onCheckedChange={(on) => setDraft((d) => ({ ...d, reminder_enabled: on }))} />
              <div className="space-y-0.5">
                <Label htmlFor="wf-reminder">{ts("reminder")}</Label>
                <p className="text-xs text-muted-foreground">{ts("reminderNote")}</p>
              </div>
            </div>
            {draft.reminder_enabled && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="wf-minutes">{ts("reminderMinutes")}</Label>
                  <Input id="wf-minutes" type="number" min={15} max={1440} value={draft.reminder_after_minutes} readOnly={readOnly}
                    onChange={(e) => setDraft((d) => ({ ...d, reminder_after_minutes: Math.min(1440, Math.max(15, Math.round(Number(e.target.value) || 15))) }))} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="wf-reminder-text">{ts("reminderText")}</Label>
                  <Textarea id="wf-reminder-text" value={draft.reminder_text} readOnly={readOnly} maxLength={500}
                    onChange={(e) => setDraft((d) => ({ ...d, reminder_text: e.target.value }))} />
                  <p className="text-xs text-muted-foreground">{ts("reminderTextHint")}</p>
                  <FieldErrors id="wf-reminder-text-error" messages={errorMap.get("reminder_text") ?? []} />
                </div>
              </>
            )}
            {emailToolsUiEnabled() && <EmailToolSection draft={draft} readOnly={readOnly} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />}
          </section>
          <div className="mt-6 max-w-xl"><FormAlertsCard formVersion={form.updated_at} kind="web" formId={form.id} canManage={canManage} /></div>
        </TabsContent>

        <TabsContent value="responses" className="mt-4">
          {tab === "responses" && <WebFormResponses formId={form.id} definition={form.definition} />}
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** One answer, marked when the contact already had another value (`conflict_fields`). Only the answer is cut off, not the mark. */
export function AnswerValue({ row, fieldId, titles }: {
  row: Pick<WebFormDraftRow, "answers" | "conflict_fields">; fieldId: string; titles?: Parameters<typeof formatAnswer>[3];
}) {
  const t = useTranslations("WebForms.responses");
  return (
    <>
      <div className="truncate">{formatAnswer(row.answers?.[fieldId], t("yes"), t("no"), titles)}</div>
      {(row.conflict_fields ?? []).includes(fieldId) && (
        <Badge variant="outline" title={t("differentValueHint")}
          className="mt-1 flex h-auto w-fit shrink whitespace-normal rounded-full border-transparent bg-amber-500/12 px-2.5 text-xs font-medium text-amber-700 dark:text-amber-400">
          {t("differentValue")}
        </Badge>
      )}
    </>
  );
}

function WebFormResponses({ formId, definition }: { formId: string; definition: FormDefinition }) {
  const t = useTranslations("WebForms.responses");
  const tRs = useTranslations("WebForms.reminderStatus");
  const tRr = useTranslations("WebForms.reminderReason");
  const format = useFormatter();
  const [filter, setFilter] = useState<"all" | "open" | "finished">("finished");
  const [rows, setRows] = useState<WebFormDraftRow[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const titles = useMemo(() => optionTitles(definition), [definition]);
  const inputs = useMemo(() => definition.screens.flatMap((s) => s.fields).filter((f) => isInputField(f.type)), [definition]);

  async function load(cursor: string | null) {
    setLoading(true);
    setFailed(false);
    try {
      const page = await listWebFormResponses(formId, { status: filter === "all" ? undefined : filter, cursor });
      setRows((prev) => (cursor ? [...prev, ...page.drafts] : page.drafts));
      setNext(page.next);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formId, filter]);

  const reminder = (row: WebFormDraftRow) => {
    if (!row.reminder_status) return "";
    const status = tRs.has(row.reminder_status) ? tRs(row.reminder_status) : readableCode(row.reminder_status);
    const reason = row.reminder_reason ? (tRr.has(row.reminder_reason) ? tRr(row.reminder_reason) : tRr("other")) : "";
    return reason ? `${status} (${reason})` : status;
  };

  return (
    <div className="space-y-3">
      <div className="w-48">
        <OptionSelect value={filter} aria-label={t("filter")} onValueChange={(v) => setFilter(v as typeof filter)}
          options={[{ value: "finished", label: t("finished") }, { value: "open", label: t("open") }, { value: "all", label: t("all") }]} />
      </div>
      {failed && <p role="alert" className="text-sm text-destructive">{t("loadError")}</p>}
      {!loading && !failed && rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border">
          <Table>
            <TableHeader className="bg-muted">
              <TableRow>
                <TableHead className="text-xs">{t("colWhen")}</TableHead>
                <TableHead className="text-xs">{t("colContact")}</TableHead>
                <TableHead className="text-xs">{t("colStatus")}</TableHead>
                <TableHead className="text-xs">{t("colReminder")}</TableHead>
                {inputs.map((f) => <TableHead key={f.id} className="text-xs">{f.label}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {format.dateTime(new Date(row.finished_at ?? row.updated_at), { dateStyle: "medium", timeStyle: "short" })}
                  </TableCell>
                  <TableCell className="text-sm">{row.contact_id ? (row.contact_name || t("unnamed")) : t("anonymous")}</TableCell>
                  <TableCell className="text-xs">{row.status === "finished" ? t("finished") : t("stepN", { n: row.step })}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{reminder(row)}</TableCell>
                  {inputs.map((f) => (
                    <TableCell key={f.id} className="max-w-[16rem] text-sm">
                      <AnswerValue row={row} fieldId={f.id} titles={titles.get(f.id)} />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label={t("loading")} />}
      {next && !loading && <Button variant="outline" size="sm" onClick={() => void load(next)}>{t("loadMore")}</Button>}
    </div>
  );
}

/** v2.4-g: which answers go to Mailchimp. Both an email field and a consent field are needed; the person confirms by email first. */
function EmailToolSection({ draft, readOnly, onChange }: {
  draft: Draft; readOnly: boolean; onChange: (patch: Pick<Draft, "email_tool_email_field" | "email_tool_consent_field">) => void;
}) {
  const t = useTranslations("WebForms.emailTool");
  const choice = (id: string, label: string, type: "email" | "opt_in", key: "email_tool_email_field" | "email_tool_consent_field") => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <OptionSelect id={id} value={draft[key] ?? NO_FIELD} disabled={readOnly}
        options={[{ value: NO_FIELD, label: t("none") }, ...fieldsOfType(draft.definition, type).map((f) => ({ value: f.id, label: f.label || f.id }))]}
        onValueChange={(v) => onChange({ email_tool_email_field: draft.email_tool_email_field ?? null, email_tool_consent_field: draft.email_tool_consent_field ?? null,
          [key]: v === NO_FIELD ? null : v })} />
    </div>
  );
  return (
    <div className="space-y-3 border-t border-border/60 pt-4">
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <p className="text-xs text-muted-foreground">{t("help")}</p>
      </div>
      {choice("wf-email-tool-email", t("emailField"), "email", "email_tool_email_field")}
      {choice("wf-email-tool-consent", t("consentField"), "opt_in", "email_tool_consent_field")}
    </div>
  );
}
