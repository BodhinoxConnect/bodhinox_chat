"use client";

// The questions of one form screen, shared by the WhatsApp and the web form builder: one line per
// question, one open at a time, and "Add question" as the last row.

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Plus } from "lucide-react";

import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { FlowCustomField } from "@/components/flows/forms/use-pickers";
import { FORM_LIMITS } from "@/lib/whatsapp/forms/definition";
import type { FormField, FormFieldType } from "@/lib/whatsapp/forms/types";
import { FIELD_ICONS, FieldEditor } from "./field-editor";
import { moveItem } from "./form-editing";

/** The Add question menu; the test checks that every field type is in it once. */
export const QUESTION_GROUPS: { label: "typesTyped" | "typesChoices" | "typesText"; types: FormFieldType[] }[] = [
  { label: "typesTyped", types: ["short_text", "long_text", "email", "phone", "number", "date"] },
  { label: "typesChoices", types: ["dropdown", "radio", "checkboxes", "opt_in"] },
  { label: "typesText", types: ["heading", "paragraph"] },
];

/** Give it a key per screen: which question is open belongs to one screen. */
export function QuestionList({ fields, path, errors, readOnly, customFields, createField, onChange, onRestructure }: {
  fields: FormField[];
  /** `screens.N`, for the errors. */
  path: string;
  errors: Map<string, string[]>;
  readOnly: boolean;
  customFields: FlowCustomField[];
  createField: (type: FormFieldType) => FormField;
  onChange: (fields: FormField[]) => void;
  /** Questions were moved or removed, so errors placed by position no longer fit. */
  onRestructure: (fields: FormField[]) => void;
}) {
  const t = useTranslations("Forms.builder");
  const tType = useTranslations("Forms.fieldTypes");
  // A question's own id can be edited, so each row gets a key that stays with it when it moves.
  const [keys, setKeys] = useState(() => fields.map((_, i) => i));
  const [openKey, setOpenKey] = useState<number | null>(null);
  const openInput = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const added = useRef(false);

  function add(type: FormFieldType) {
    const key = Math.max(-1, ...keys) + 1;
    setKeys([...keys, key]);
    setOpenKey(key);
    added.current = true;
    onChange([...fields, createField(type)]);
  }

  return (
    <div className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
      {fields.length === 0 && <p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("noFields")}</p>}
      {fields.map((field, i) => (
        <FieldEditor
          key={keys[i]}
          field={field}
          path={`${path}.fields.${i}`}
          errors={errors}
          readOnly={readOnly}
          customFields={customFields}
          isFirst={i === 0}
          isLast={i === fields.length - 1}
          open={openKey === keys[i]}
          onToggle={() => setOpenKey(openKey === keys[i] ? null : keys[i])}
          inputRef={openInput}
          onChange={(next) => onChange(fields.map((f, j) => (j === i ? next : f)))}
          onRemove={() => {
            setKeys(keys.filter((_, j) => j !== i));
            setOpenKey(null);
            onRestructure(fields.filter((_, j) => j !== i));
            // After the redraw: on a full screen the button is off until this question is gone.
            requestAnimationFrame(() => addButton.current?.focus());
          }}
          onMove={(delta) => {
            setKeys(moveItem(keys, i, i + delta));
            onRestructure(moveItem(fields, i, i + delta));
          }}
        />
      ))}
      {!readOnly && (
        <div data-support-area="forms.builder.palette" className="border-t border-separator">
          <DropdownMenu onOpenChange={(open) => { if (open) added.current = false; }}>
            <DropdownMenuTrigger
              ref={addButton}
              disabled={fields.length >= FORM_LIMITS.maxFieldsPerScreen}
              className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-start text-body font-medium text-primary outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
            >
              <span className="flex size-7 shrink-0 items-center justify-center"><Plus className="size-4" aria-hidden /></span>
              {t("addQuestion")}
            </DropdownMenuTrigger>
            {/* After a pick the cursor goes to the new question's text, otherwise back to the button. */}
            <DropdownMenuContent className="w-auto min-w-60" finalFocus={() => (added.current ? openInput.current : true)}>
              {QUESTION_GROUPS.map((group) => (
                <DropdownMenuGroup key={group.label}>
                  <DropdownMenuLabel>{t(group.label)}</DropdownMenuLabel>
                  {group.types.map((type) => {
                    const Icon = FIELD_ICONS[type];
                    return (
                      <DropdownMenuItem key={type} onClick={() => add(type)}>
                        <Icon aria-hidden /> {tType(type)}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuGroup>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}
