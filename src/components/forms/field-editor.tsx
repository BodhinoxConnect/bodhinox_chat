"use client";

import { useId, useState, type Ref } from "react";
import { useTranslations } from "next-intl";
import {
  AlignLeft, ArrowDown, ArrowUp, Calendar, CheckSquare, ChevronDown, ChevronRight, CircleDot, Hash, Heading, Mail, Phone, Pilcrow,
  Plus, SquareCheck, TextCursorInput, Trash2, X, type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { FORM_LABEL_MAX, FORM_LIMITS } from "@/lib/whatsapp/forms/definition";
import type { FormField, FormFieldType, FormSaveTo } from "@/lib/whatsapp/forms/types";
import type { FlowCustomField } from "@/components/flows/forms/use-pickers";
import { errorsUnder, fieldCapabilities, newOption } from "./form-editing";

export const FIELD_ICONS: Record<FormFieldType, LucideIcon> = {
  heading: Heading,
  paragraph: Pilcrow,
  short_text: TextCursorInput,
  long_text: AlignLeft,
  email: Mail,
  phone: Phone,
  number: Hash,
  date: Calendar,
  dropdown: ChevronDown,
  radio: CircleDot,
  checkboxes: CheckSquare,
  opt_in: SquareCheck,
};

// Base UI's Select treats "" as nothing picked; "Don't save" uses this instead.
const SAVE_NONE = "__none__";

function saveToValue(saveTo: FormSaveTo | null | undefined): string {
  if (!saveTo) return "";
  return saveTo.kind === "contact_field" ? `contact:${saveTo.field}` : `custom:${saveTo.field_id}`;
}

function parseSaveTo(value: string): FormSaveTo | null {
  if (value.startsWith("contact:")) return { kind: "contact_field", field: value.slice(8) as "name" | "email" | "company" };
  if (value.startsWith("custom:")) return { kind: "custom_field", field_id: value.slice(7) };
  return null;
}

/** Error text under one input; the id ties it to the input via aria-describedby. */
export function FieldErrors({ id, messages }: { id: string; messages: string[] }) {
  if (messages.length === 0) return null;
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {messages.join(" ")}
    </p>
  );
}

interface FieldEditorProps {
  field: FormField;
  path: string;
  errors: Map<string, string[]>;
  readOnly: boolean;
  customFields: FlowCustomField[];
  isFirst: boolean;
  isLast: boolean;
  /** The question's settings show under its line. */
  open: boolean;
  onToggle: () => void;
  /** The open question's text box. */
  inputRef?: Ref<HTMLInputElement & HTMLTextAreaElement>;
  onChange: (field: FormField) => void;
  onRemove: () => void;
  onMove: (delta: -1 | 1) => void;
}

/** One question: a line with its text and type, and its settings under it while open. */
export function FieldEditor(props: FieldEditorProps) {
  const { field, path, errors, open, onToggle } = props;
  const t = useTranslations("Forms.builder");
  const tType = useTranslations("Forms.fieldTypes");
  const uid = useId();
  const Icon = FIELD_ICONS[field.type];
  const messages = errorsUnder(errors, path);

  return (
    <div className="relative not-first:before:absolute not-first:before:start-14 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px not-first:before:bg-separator">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? `${uid}-settings` : undefined}
        onClick={onToggle}
        className="flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-start outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50"
      >
        <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground"><Icon className="size-4" aria-hidden /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body font-medium text-foreground">{field.label || t("untitledField")}</span>
          <span className="block truncate text-footnote text-muted-foreground">
            {tType(field.type)}{field.required === true && ` · ${t("required")}`}
          </span>
          {/* Closed, the line says what is wrong; open, each message sits by its box. */}
          {!open && messages.length > 0 && <span className="block text-footnote text-destructive">{messages.join(" ")}</span>}
        </span>
        <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open ? "rotate-90" : "rtl:-scale-x-100")} aria-hidden />
      </button>
      {open && (
        <div id={`${uid}-settings`} className="space-y-4 px-4 pt-3 pb-4">
          <FieldSettings {...props} />
        </div>
      )}
    </div>
  );
}

function FieldSettings({ field, path, errors, readOnly, customFields, isFirst, isLast, inputRef, onChange, onRemove, onMove }: FieldEditorProps) {
  const t = useTranslations("Forms.builder");
  const uid = useId();
  const caps = fieldCapabilities(field.type);
  const display = !caps.required;
  const err = (key: string) => errors.get(`${path}.${key}`) ?? [];
  const errId = (key: string) => `${uid}-${key}-error`;
  const described = (key: string) => (err(key).length ? errId(key) : undefined);
  const set = (patch: Partial<FormField>) => onChange({ ...field, ...patch });
  const setNumber = (key: "min" | "max", raw: string) => {
    const next = { ...field };
    if (raw === "") delete next[key];
    else next[key] = Number(raw);
    onChange(next);
  };
  // More options starts open when something in it is already set, and stays open while it holds a problem.
  const [moreOpen, setMoreOpen] = useState(() => !!field.helper || field.min !== undefined || field.max !== undefined || !!field.save_to);
  const moreHasErrors = !display && ["id", "helper", "min", "max", "save_to"].some((key) => err(key).length > 0);
  const showMore = moreOpen || moreHasErrors;
  const labelMax = FORM_LABEL_MAX[field.type];

  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${uid}-label`}>{display ? t("textLabel") : t("questionLabel")}</Label>
        {field.type === "paragraph" ? (
          <Textarea
            ref={inputRef}
            id={`${uid}-label`}
            value={field.label}
            readOnly={readOnly}
            maxLength={FORM_LABEL_MAX.paragraph}
            aria-invalid={err("label").length > 0}
            aria-describedby={described("label")}
            onChange={(e) => set({ label: e.target.value })}
            className="min-h-20 bg-muted"
          />
        ) : (
          <Input
            ref={inputRef}
            id={`${uid}-label`}
            value={field.label}
            readOnly={readOnly}
            maxLength={FORM_LABEL_MAX[field.type]}
            aria-invalid={err("label").length > 0}
            aria-describedby={described("label")}
            onChange={(e) => set({ label: e.target.value })}
            className="bg-muted"
          />
        )}
        {field.label.length >= labelMax * 0.8 && (
          <p className="text-xs text-muted-foreground">{t("charCount", { count: field.label.length, max: labelMax })}</p>
        )}
        <FieldErrors id={errId("label")} messages={err("label")} />
      </div>

      {caps.options && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">{t("options")}</legend>
          {(field.options ?? []).map((option, i) => (
            <div key={i} className="space-y-1">
              <div className="flex items-center gap-2">
                <Input
                  value={option.title}
                  readOnly={readOnly}
                  maxLength={FORM_LIMITS.optionTitleMax}
                  aria-label={t("optionN", { n: i + 1 })}
                  aria-invalid={errorsUnder(errors, `${path}.options.${i}`).length > 0}
                  onChange={(e) => {
                    const options = [...(field.options ?? [])];
                    options[i] = { ...option, title: e.target.value };
                    set({ options });
                  }}
                  className="bg-muted"
                />
                {!readOnly && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("removeOptionN", { n: i + 1 })}
                    onClick={() => set({ options: (field.options ?? []).filter((_, j) => j !== i) })}
                  >
                    <X />
                  </Button>
                )}
              </div>
              <FieldErrors id={errId(`option-${i}`)} messages={errorsUnder(errors, `${path}.options.${i}`)} />
            </div>
          ))}
          <FieldErrors id={errId("options")} messages={err("options")} />
          {!readOnly && (field.options?.length ?? 0) < FORM_LIMITS.maxOptions && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => set({ options: [...(field.options ?? []), newOption(field, t("optionN", { n: (field.options?.length ?? 0) + 1 }))] })}
            >
              <Plus /> {t("addOption")}
            </Button>
          )}
        </fieldset>
      )}

      {!display && (
        <div className="flex min-h-8 items-center justify-between gap-4">
          <Label htmlFor={`${uid}-required`}>{t("required")}</Label>
          <Switch
            id={`${uid}-required`}
            checked={field.required === true}
            disabled={readOnly}
            onCheckedChange={(checked) => set({ required: checked })}
          />
        </div>
      )}

      {!display && (
        <div>
          <button
            type="button"
            aria-expanded={showMore}
            aria-controls={showMore ? `${uid}-more` : undefined}
            disabled={moreHasErrors}
            onClick={() => setMoreOpen(!moreOpen)}
            className="-mx-1 flex min-h-8 items-center gap-1 rounded-md px-1 text-sm font-medium text-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11"
          >
            {t("moreOptions")}
            <ChevronRight className={cn("size-4 transition-transform motion-reduce:transition-none", showMore ? "rotate-90" : "rtl:-scale-x-100")} aria-hidden />
          </button>
          {showMore && (
            <div id={`${uid}-more`} className="mt-2 space-y-4">
              {caps.helper && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${uid}-helper`}>{t("helper")}</Label>
                  <Input
                    id={`${uid}-helper`}
                    value={field.helper ?? ""}
                    readOnly={readOnly}
                    maxLength={FORM_LIMITS.helperMax}
                    aria-describedby={described("helper")}
                    onChange={(e) => {
                      const next = { ...field };
                      if (e.target.value) next.helper = e.target.value;
                      else delete next.helper;
                      onChange(next);
                    }}
                    className="bg-muted"
                  />
                  <FieldErrors id={errId("helper")} messages={err("helper")} />
                </div>
              )}
              {(caps.min || caps.max) && (
                <div className="grid grid-cols-2 gap-3">
                  {(["min", "max"] as const).filter((key) => caps[key]).map((key) => (
                    <div key={key} className="space-y-1.5">
                      <Label htmlFor={`${uid}-${key}`}>
                        {field.type === "checkboxes" ? t(key === "min" ? "minSelected" : "maxSelected") : t(key === "min" ? "minChars" : "maxChars")}
                      </Label>
                      <Input
                        id={`${uid}-${key}`}
                        type="number"
                        min={0}
                        inputMode="numeric"
                        value={field[key] ?? ""}
                        readOnly={readOnly}
                        aria-invalid={err(key).length > 0}
                        aria-describedby={described(key)}
                        onChange={(e) => setNumber(key, e.target.value)}
                        className="bg-muted"
                      />
                      <FieldErrors id={errId(key)} messages={err(key)} />
                    </div>
                  ))}
                </div>
              )}

              {caps.saveTo && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${uid}-save`}>{t("saveTo")}</Label>
                  <Select
                    items={[
                      { value: SAVE_NONE, label: t("saveToNone") },
                      { value: "contact:name", label: t("contactName") },
                      { value: "contact:email", label: t("contactEmail") },
                      { value: "contact:company", label: t("contactCompany") },
                      ...customFields.map((cf) => ({ value: `custom:${cf.id}`, label: cf.field_name })),
                    ]}
                    value={saveToValue(field.save_to) || SAVE_NONE}
                    disabled={readOnly}
                    onValueChange={(next) => {
                      if (typeof next === "string") set({ save_to: parseSaveTo(next === SAVE_NONE ? "" : next) });
                    }}
                  >
                    <SelectTrigger id={`${uid}-save`} aria-describedby={described("save_to")} className="h-9 w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SAVE_NONE}>{t("saveToNone")}</SelectItem>
                      <SelectGroup>
                        <SelectLabel>{t("saveToContact")}</SelectLabel>
                        <SelectItem value="contact:name">{t("contactName")}</SelectItem>
                        <SelectItem value="contact:email">{t("contactEmail")}</SelectItem>
                        <SelectItem value="contact:company">{t("contactCompany")}</SelectItem>
                      </SelectGroup>
                      {customFields.length > 0 && (
                        <SelectGroup>
                          <SelectLabel>{t("saveToCustom")}</SelectLabel>
                          {customFields.map((cf) => (
                            <SelectItem key={cf.id} value={`custom:${cf.id}`}>{cf.field_name}</SelectItem>
                          ))}
                        </SelectGroup>
                      )}
                    </SelectContent>
                  </Select>
                  <FieldErrors id={errId("save_to")} messages={err("save_to")} />
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor={`${uid}-id`}>{t("fieldId")}</Label>
                <Input
                  id={`${uid}-id`}
                  value={field.id}
                  readOnly={readOnly}
                  maxLength={40}
                  aria-invalid={err("id").length > 0}
                  aria-describedby={described("id") ?? `${uid}-id-hint`}
                  onChange={(e) => set({ id: e.target.value.toLowerCase() })}
                  className="bg-muted font-mono text-xs"
                />
                <p id={`${uid}-id-hint`} className="text-xs text-muted-foreground">{t("fieldIdHint")}</p>
                <FieldErrors id={errId("id")} messages={err("id")} />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Display fields have no ID input, so their id errors (e.g. a duplicate id) are listed here. */}
      <FieldErrors id={errId("type")} messages={[...err("type"), ...err("required"), ...(display ? err("id") : [])]} />

      {!readOnly && (
        <div className="flex items-center gap-1 border-t border-separator pt-3">
          <Button variant="ghost" size="icon-sm" aria-label={t("moveFieldUp")} title={t("moveFieldUp")} disabled={isFirst} onClick={() => onMove(-1)}>
            <ArrowUp />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={t("moveFieldDown")} title={t("moveFieldDown")} disabled={isLast} onClick={() => onMove(1)}>
            <ArrowDown />
          </Button>
          <Button variant="ghost" size="sm" className="ms-auto text-destructive" onClick={onRemove}>
            <Trash2 /> {t("removeField")}
          </Button>
        </div>
      )}
    </>
  );
}
