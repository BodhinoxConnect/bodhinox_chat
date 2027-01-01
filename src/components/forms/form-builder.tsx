"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { AlertTriangle, ArrowDown, ChevronLeft, ArrowUp, Copy, ExternalLink, Loader2, Lock, Plus, Save, Send, Trash2 } from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";
import { useFeature } from "@/hooks/use-feature";
import { GatedButton } from "@/components/ui/gated-button";
import { GroupedList, GroupedListField, groupedInput, groupedSelect } from "@/components/ui/grouped-list";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useCustomFields } from "@/components/flows/forms/use-pickers";
import { useWhatsAppNumbers } from "@/components/settings/numbers/use-whatsapp-numbers";
import { numberOptionLabel, pickableNumbers } from "@/components/settings/numbers/number-select";
import { FORM_LIMITS, validateFormDefinition } from "@/lib/whatsapp/forms/definition";
import {
  FORM_CATEGORIES,
  type FormCategory,
  type FormDefinition,
  type FormFieldType,
  type FormScreen,
  type WhatsAppForm,
} from "@/lib/whatsapp/forms/types";
import { duplicateForm, getForm, publishForm, saveForm, type FormApiError } from "./form-api";
import {
  canAddScreen,
  dropIndexedErrors,
  errorsByPath,
  errorsUnder,
  isLockedStatus,
  metaErrorMessages,
  moveItem,
  newField,
  newScreen,
  unplacedErrors,
  withoutMetaErrors,
} from "./form-editing";
import { FieldErrors } from "./field-editor";
import { FormAlertsCard } from "./form-alerts-card";
import { FormPreview } from "./form-preview";
import { FormReport } from "./form-report";
import { FormResponses } from "./form-responses";
import { FormStatusBadge } from "./form-status-badge";
import { QuestionList } from "./question-list";

interface Draft {
  name: string;
  category: FormCategory;
  definition: FormDefinition;
  uses_endpoint: boolean;
  /** The form's number; empty when it has none yet (publishing binds the default). */
  whatsapp_config_id: string;
}

const draftOf = (form: WhatsAppForm): Draft => ({
  name: form.name,
  category: form.category,
  definition: form.definition,
  uses_endpoint: form.uses_endpoint,
  whatsapp_config_id: form.whatsapp_config_id ?? "",
});

export function FormBuilder({
  initialForm,
  canManage,
  encryptionConfigured,
  initialTab = "build",
  reportsOn = false,
}: {
  initialForm: WhatsAppForm;
  canManage: boolean;
  encryptionConfigured: boolean;
  initialTab?: "build" | "responses";
  /** Show the Report tab (backlog 180): the server says whether it is on. */
  reportsOn?: boolean;
}) {
  const router = useRouter();
  const mayExport = useFeature("contacts.export");
  const t = useTranslations("Forms.builder");
  const tType = useTranslations("Forms.fieldTypes");
  const tCat = useTranslations("Forms.categories");
  const tGate = useTranslations("GatedButton");
  const tn = useTranslations("whatsappNumbers");
  const customFields = useCustomFields();
  const { numbers } = useWhatsAppNumbers();

  const [form, setForm] = useState(initialForm);
  const [draft, setDraft] = useState<Draft>(() => draftOf(initialForm));
  const [screenIndex, setScreenIndex] = useState(0);
  const [errors, setErrors] = useState<FormApiError[]>([]);
  const [busy, setBusy] = useState<"save" | "publish" | "duplicate" | null>(null);
  const [tab, setTab] = useState<"build" | "responses" | "report">(initialTab);

  const locked = isLockedStatus(form.status);
  const readOnly = locked || !canManage;
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(draftOf(form)), [draft, form]);
  const errorMap = useMemo(() => errorsByPath(errors), [errors]);
  const screens = draft.definition.screens;
  const current = Math.min(screenIndex, screens.length - 1);
  const screen = screens[current];
  const metaErrors = metaErrorMessages(form.validation_errors);
  const looseErrors = unplacedErrors(errors);
  // Disconnected numbers are not offered, except the form's own (marked "(disconnected)").
  const pickable = pickableNumbers(numbers, draft.whatsapp_config_id || null);
  // Once its Meta Flow exists, a form can only move to a number of the same WABA.
  const numberChoices = form.meta_flow_id ? pickable.filter((n) => n.waba_id && n.waba_id === form.waba_id) : pickable;

  // Same guard as the flow editor: catches reloads and closed tabs, not
  // client-side route changes.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  function setDefinition(update: (definition: FormDefinition) => FormDefinition) {
    setDraft((d) => ({ ...d, definition: update(d.definition) }));
  }

  function updateScreen(index: number, patch: Partial<FormScreen>) {
    setDefinition((def) => ({ ...def, screens: def.screens.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));
  }

  const createField = (type: FormFieldType) =>
    newField(draft.definition, type, { label: tType(type), option: (n) => t("optionN", { n }) });

  function addScreen() {
    const next = newScreen(draft.definition, { title: t("newScreenTitle"), button: t("newScreenButton") });
    setDefinition((def) => ({ ...def, screens: [...def.screens, next] }));
    setScreenIndex(screens.length);
    // The button that was pressed may be gone: go on in the new screen.
    requestAnimationFrame(() => document.getElementById("screen-title")?.focus());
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

  /** Validates locally, then PUTs. Resolves true when the server accepted it. */
  async function save(): Promise<boolean> {
    const local = validateFormDefinition(draft.definition);
    const nameError = draft.name.trim() ? [] : [{ path: "name", message: t("nameRequired") }];
    if (!local.ok || nameError.length) {
      setErrors([...nameError, ...(local.ok ? [] : local.errors)]);
      toast.error(t("fixErrors"));
      return false;
    }
    const { whatsapp_config_id, ...fields } = draft;
    const result = await saveForm(form.id, {
      ...fields,
      name: draft.name.trim(),
      definition: local.definition,
      ...(whatsapp_config_id ? { whatsapp_config_id } : {}),
    });
    if (!result.ok) {
      setErrors(result.errors.length ? result.errors : [{ message: result.error ?? t("saveError") }]);
      toast.error(result.status === 422 ? t("fixErrors") : (result.error ?? t("saveError")));
      return false;
    }
    setErrors([]);
    setForm(result.form);
    setDraft(draftOf(result.form));
    return true;
  }

  async function handleSave() {
    setBusy("save");
    try {
      if (await save()) toast.success(t("saved"));
    } catch {
      toast.error(t("saveError"));
    } finally {
      setBusy(null);
    }
  }

  async function handlePublish() {
    setBusy("publish");
    try {
      if (dirty && !(await save())) return;
      const result = await publishForm(form.id);
      if (!result.ok) {
        setErrors(result.errors.length ? result.errors : [{ message: result.error ?? t("publishError") }]);
        toast.error(t("publishFailed"));
        // A 422 from Meta also stored status=error and its validation errors on
        // the row; refresh the form so the badge and Meta errors match. The
        // draft is left alone so unsaved edits survive.
        if (result.status === 422) {
          const fresh = await getForm(form.id).catch(() => null);
          if (fresh) {
            setForm(fresh);
            setErrors((current) => withoutMetaErrors(current, fresh.validation_errors));
          }
        }
        return;
      }
      setErrors([]);
      setForm(result.form);
      setDraft(draftOf(result.form));
      toast.success(t("published"));
    } catch {
      toast.error(t("publishError"));
    } finally {
      setBusy(null);
    }
  }

  async function handleDuplicate() {
    setBusy("duplicate");
    try {
      const result = await duplicateForm(form.id);
      if (!result.ok) throw new Error(result.error ?? t("duplicateError"));
      router.push(`/forms/${result.form.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("duplicateError"));
    } finally {
      setBusy(null);
    }
  }

  if (!screen) return null;
  const screenPath = `screens.${current}`;
  const screenErr = (key: string) => errorMap.get(`${screenPath}.${key}`) ?? [];
  const addScreenButton = readOnly ? null : (
    <Button variant="ghost" size="sm" onClick={addScreen} disabled={!canAddScreen(draft.definition)}>
      <Plus /> {t("addScreen")}
    </Button>
  );

  return (
    <div data-support-area="forms.builder" className="space-y-4">
      <header data-support-area="forms.builder.header" className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2 max-sm:basis-full">
          <Link href="/forms" aria-label={t("backToList")} className={buttonVariants({ variant: "ghost", size: "icon-sm", className: "max-lg:hidden" })}>
            <ChevronLeft />
          </Link>
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={draft.name}
                readOnly={readOnly}
                maxLength={200}
                aria-label={t("nameLabel")}
                aria-invalid={(errorMap.get("name") ?? []).length > 0}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                className="h-9 max-w-sm bg-muted text-base font-semibold"
              />
              <FormStatusBadge status={form.status} />
              {dirty && <span className="text-xs text-muted-foreground">{t("unsaved")}</span>}
            </div>
            <FieldErrors id="form-name-error" messages={errorMap.get("name") ?? []} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {form.preview_url && (
            <a href={form.preview_url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>
              <ExternalLink /> {t("metaPreview")}
            </a>
          )}
          {locked ? (
            <GatedButton
              size="sm"
              canAct={canManage}
              gateReason={tGate("reasons.manageForms")}
              disabled={busy !== null}
              onClick={handleDuplicate}
            >
              {busy === "duplicate" ? <Loader2 className="animate-spin" /> : <Copy />}
              {t("duplicateToEdit")}
            </GatedButton>
          ) : (
            <>
              <GatedButton
                variant="outline"
                size="sm"
                canAct={canManage}
                gateReason={tGate("reasons.manageForms")}
                disabled={busy !== null || !dirty}
                onClick={handleSave}
              >
                {busy === "save" ? <Loader2 className="animate-spin" /> : <Save />}
                {t("save")}
              </GatedButton>
              <GatedButton
                size="sm"
                canAct={canManage}
                gateReason={tGate("reasons.manageForms")}
                disabled={busy !== null}
                onClick={handlePublish}
              >
                {busy === "publish" ? <Loader2 className="animate-spin" /> : <Send />}
                {t("publish")}
              </GatedButton>
            </>
          )}
        </div>
      </header>

      {locked && (
        <div className="flex items-start gap-2 rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>{t("lockedNotice")}</p>
        </div>
      )}
      {!locked && !canManage && (
        <div className="flex items-start gap-2 rounded-xl bg-muted px-3 py-2 text-sm text-muted-foreground">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>{t("readOnlyNotice")}</p>
        </div>
      )}
      {(looseErrors.length > 0 || metaErrors.length > 0) && (
        <div role="alert" className="space-y-1 rounded-xl border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <p className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4" aria-hidden /> {metaErrors.length > 0 ? t("metaErrorsTitle") : t("errorsTitle")}
          </p>
          <ul className="list-disc space-y-0.5 pl-6">
            {[...looseErrors, ...metaErrors].map((message, i) => <li key={i}>{message}</li>)}
          </ul>
        </div>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as "build" | "responses" | "report")}>
        <TabsList className="w-fit">
          <TabsTrigger value="build" className="px-3">{t("tabBuild")}</TabsTrigger>
          <TabsTrigger value="responses" className="px-3">{t("tabResponses")}</TabsTrigger>
          {reportsOn && <TabsTrigger value="report" className="px-3">{t("tabReport")}</TabsTrigger>}
        </TabsList>

        <TabsContent value="build" className="mt-4">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
            <div className="min-w-0 space-y-6">
              {/* One screen needs no strip; "Add screen" waits under the questions. */}
              {screens.length > 1 && (
                <section data-support-area="forms.builder.screens" aria-label={t("screens")} className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-foreground">{t("screensCount", { count: screens.length, max: FORM_LIMITS.maxScreens })}</h2>
                    {addScreenButton}
                  </div>
                  <div className="flex gap-2 overflow-x-auto p-1 [scrollbar-width:none]" role="tablist" aria-label={t("screens")}>
                    {screens.map((s, i) => {
                      const hasErrors = errorsUnder(errorMap, `screens.${i}`).length > 0;
                      return (
                        <button
                          key={`${s.id}-${i}`}
                          type="button"
                          role="tab"
                          aria-selected={i === current}
                          onClick={() => setScreenIndex(i)}
                          className={cn(
                            "flex min-h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-start text-[13px] font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11",
                            i === current ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <span className="tabular-nums">{i + 1}</span>
                          <span className="max-w-[10rem] truncate">{s.title || t("untitledScreen")}</span>
                          {hasErrors && <AlertTriangle className={cn("size-3.5", i !== current && "text-destructive")} aria-label={t("hasErrors")} />}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              <section data-support-area="forms.builder.screen-settings" aria-label={t("screenSettings")} className="space-y-1.5">
                {screens.length > 1 && (
                  <div className="flex items-center justify-between gap-2 ps-4">
                    <h3 className="text-footnote font-medium text-muted-foreground">{t("screenN", { n: current + 1 })}</h3>
                    {!readOnly && (
                      <div className="flex gap-0.5">
                        <Button variant="ghost" size="icon-xs" aria-label={t("moveScreenUp")} disabled={current === 0} onClick={() => moveScreen(current, -1)}>
                          <ArrowUp />
                        </Button>
                        <Button variant="ghost" size="icon-xs" aria-label={t("moveScreenDown")} disabled={current === screens.length - 1} onClick={() => moveScreen(current, 1)}>
                          <ArrowDown />
                        </Button>
                        <Button variant="ghost" size="icon-xs" aria-label={t("removeScreen")} onClick={() => removeScreen(current)} className="text-destructive">
                          <Trash2 />
                        </Button>
                      </div>
                    )}
                  </div>
                )}
                <GroupedList>
                  <GroupedListField label={t("screenTitle")} htmlFor="screen-title" error={screenErr("title").join(" ")}>
                    <Input
                      id="screen-title"
                      value={screen.title}
                      readOnly={readOnly}
                      maxLength={FORM_LIMITS.screenTitleMax}
                      aria-invalid={screenErr("title").length > 0}
                      aria-describedby={screenErr("title").length ? "screen-title-error" : undefined}
                      onChange={(e) => updateScreen(current, { title: e.target.value })}
                      className={groupedInput}
                    />
                  </GroupedListField>
                  <GroupedListField
                    label={current === screens.length - 1 ? t("submitLabel") : t("nextLabel")}
                    htmlFor="screen-button"
                    error={screenErr("button_label").join(" ")}
                  >
                    <Input
                      id="screen-button"
                      value={screen.button_label}
                      readOnly={readOnly}
                      maxLength={FORM_LIMITS.buttonLabelMax}
                      aria-invalid={screenErr("button_label").length > 0}
                      aria-describedby={screenErr("button_label").length ? "screen-button-error" : undefined}
                      onChange={(e) => updateScreen(current, { button_label: e.target.value })}
                      className={groupedInput}
                    />
                  </GroupedListField>
                </GroupedList>
                <FieldErrors id="screen-errors" messages={[...screenErr("id"), ...screenErr("fields")]} />
              </section>

              <section data-support-area="forms.builder.fields" aria-labelledby="form-questions" className="space-y-1.5">
                <h3 id="form-questions" className="px-4 text-footnote font-medium text-muted-foreground">{t("fields")}</h3>
                <QuestionList
                  key={screen.id}
                  fields={screen.fields}
                  path={screenPath}
                  errors={errorMap}
                  readOnly={readOnly}
                  customFields={customFields}
                  createField={createField}
                  onChange={(fields) => updateScreen(current, { fields })}
                  onRestructure={(fields) => {
                    updateScreen(current, { fields });
                    setErrors(dropIndexedErrors);
                  }}
                />
                {screens.length === 1 && addScreenButton}
              </section>

              <section data-support-area="forms.builder.settings" aria-label={t("settings")}>
                <GroupedList header={t("settings")}>
                  <GroupedListField label={t("category")} htmlFor="form-category" error={(errorMap.get("category") ?? []).join(" ")}>
                    <OptionSelect
                      id="form-category"
                      fit
                      className={groupedSelect}
                      value={draft.category}
                      disabled={readOnly}
                      onValueChange={(category) => setDraft((d) => ({ ...d, category: category as FormCategory }))}
                      options={FORM_CATEGORIES.map((c) => ({ value: c, label: tCat(c) }))}
                    />
                  </GroupedListField>
                  {pickable.length >= 2 && (
                    <GroupedListField label={t("number")} htmlFor="form-number" hint={form.meta_flow_id ? t("numberSameWaba") : undefined}>
                      <OptionSelect
                        id="form-number"
                        fit
                        className={groupedSelect}
                        value={draft.whatsapp_config_id}
                        disabled={readOnly || numberChoices.length < 2}
                        onValueChange={(id) => setDraft((d) => ({ ...d, whatsapp_config_id: id }))}
                        options={[
                          ...(!draft.whatsapp_config_id ? [{ value: "", label: t("numberDefault") }] : []),
                          ...(draft.whatsapp_config_id && !numberChoices.some((n) => n.id === draft.whatsapp_config_id)
                            ? [{ value: draft.whatsapp_config_id, label: t("numberUnavailable") }]
                            : []),
                          ...numberChoices.map((n) => ({ value: n.id, label: numberOptionLabel(n, tn) })),
                        ]}
                      />
                    </GroupedListField>
                  )}
                  <GroupedListField
                    stacked
                    label={t("successMessage")}
                    hint={t("successHint")}
                    htmlFor="form-success"
                    error={(errorMap.get("success_message") ?? []).join(" ")}
                  >
                    <Textarea
                      id="form-success"
                      aria-describedby="form-success-hint form-success-error"
                      value={draft.definition.success_message ?? ""}
                      readOnly={readOnly}
                      maxLength={FORM_LIMITS.successMessageMax}
                      placeholder={t("successPlaceholder")}
                      onChange={(e) => setDefinition((def) => {
                        const next = { ...def };
                        if (e.target.value) next.success_message = e.target.value;
                        else delete next.success_message;
                        return next;
                      })}
                      className="min-h-20 bg-muted"
                    />
                  </GroupedListField>
                  <GroupedListField
                    label={t("usesEndpoint")}
                    labelId="form-endpoint-label"
                    hint={<span id="form-endpoint-hint">{encryptionConfigured ? t("usesEndpointHint") : t("usesEndpointNoKey")}</span>}
                  >
                    <Switch
                      id="form-endpoint"
                      checked={draft.uses_endpoint}
                      disabled={readOnly || (!encryptionConfigured && !draft.uses_endpoint)}
                      aria-labelledby="form-endpoint-label"
                      aria-describedby="form-endpoint-hint"
                      onCheckedChange={(checked) => setDraft((d) => ({ ...d, uses_endpoint: checked }))}
                    />
                  </GroupedListField>
                </GroupedList>
              </section>
              {/* Saved on its own: a published form is locked, its alerts are not. Reads the saved questions again after a save. */}
              <FormAlertsCard formVersion={form.updated_at} kind="whatsapp" formId={form.id} canManage={canManage} />
            </div>

            <aside data-support-area="forms.builder.preview" aria-label={t("previewTitle")} className="space-y-2 lg:sticky lg:-top-16 lg:self-start">
              <h2 className="text-sm font-semibold text-foreground">{t("previewTitle")}</h2>
              <FormPreview
                definition={draft.definition}
                screenIndex={current}
                onScreenChange={setScreenIndex}
                formName={draft.name}
              />
            </aside>
          </div>
        </TabsContent>

        <TabsContent value="responses" className="mt-4">
          {tab === "responses" && (
            <FormResponses formId={form.id} definition={form.definition} canExport={canManage && mayExport} />
          )}
        </TabsContent>

        {reportsOn && (
          <TabsContent value="report" className="mt-4">
            {tab === "report" && <FormReport formId={form.id} formName={form.name} />}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
