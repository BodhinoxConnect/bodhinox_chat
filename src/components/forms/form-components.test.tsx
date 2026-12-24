import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FORM_FIELD_TYPES, type FormDefinition } from "@/lib/whatsapp/forms/types";

vi.mock("next-intl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-intl")>()),
  useTranslations: () => (key: string) => key,
}));

import { FormPreview } from "./form-preview";
import { FieldEditor } from "./field-editor";
import { QUESTION_GROUPS, QuestionList } from "./question-list";
import { errorsByPath } from "./form-editing";

const definition: FormDefinition = {
  version: 1,
  screens: [
    {
      id: "SCREEN_1",
      title: "About you",
      button_label: "Continue",
      fields: FORM_FIELD_TYPES.map((type) => ({
        id: type,
        type,
        label: `Label ${type}`,
        ...(type === "dropdown" || type === "radio" || type === "checkboxes"
          ? { options: [{ id: "a", title: `Pick ${type}` }] }
          : {}),
      })),
    },
    { id: "SCREEN_2", title: "Done", button_label: "Send", fields: [{ id: "x", type: "short_text", label: "X" }] },
  ],
};

describe("form builder components", () => {
  it("renders every field type in the WhatsApp preview with the screen's footer", () => {
    const html = renderToStaticMarkup(
      <FormPreview definition={definition} screenIndex={0} onScreenChange={() => {}} formName="Signup" />,
    );
    for (const type of FORM_FIELD_TYPES) expect(html, type).toContain(`Label ${type}`);
    expect(html).toContain("Pick radio");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("Continue");
    expect(html).toContain("About you");
  });

  it("shows server errors next to the matching input and hides edit controls when read-only", () => {
    const field = { id: "email", type: "email" as const, label: "Email", required: true, save_to: { kind: "contact_field" as const, field: "email" as const } };
    const errors = errorsByPath([{ path: "definition.screens.0.fields.0.label", message: "Label is too long" }]);
    const editable = renderToStaticMarkup(
      <FieldEditor
        field={field}
        path="screens.0.fields.0"
        errors={errors}
        readOnly={false}
        customFields={[{ id: "11111111-1111-4111-8111-111111111111", field_name: "Plan" }]}
        isFirst
        isLast
        open
        onToggle={() => {}}
        onChange={() => {}}
        onRemove={() => {}}
        onMove={() => {}}
      />,
    );
    expect(editable).toContain("Label is too long");
    expect(editable).toContain('aria-invalid="true"');
    expect(editable).toContain("removeField");
    // "Save answer to" is the shared Select (its menu, with the custom fields, renders only when open).
    expect(editable).toMatch(/id="[^"]*-save"[^>]*data-slot="select-trigger"|data-slot="select-trigger"[^>]*id="[^"]*-save"/);

    const locked = renderToStaticMarkup(
      <FieldEditor
        field={field}
        path="screens.0.fields.0"
        errors={new Map()}
        readOnly
        customFields={[]}
        isFirst
        isLast
        open
        onToggle={() => {}}
        onChange={() => {}}
        onRemove={() => {}}
        onMove={() => {}}
      />,
    );
    expect(locked).not.toContain("removeField");
    expect(locked).toContain("readOnly");
  });

  const row = (props: Partial<React.ComponentProps<typeof FieldEditor>>) => renderToStaticMarkup(
    <FieldEditor field={{ id: "city", type: "short_text", label: "Your city" }} path="screens.0.fields.0" errors={new Map()} readOnly={false}
      customFields={[]} isFirst isLast open={false} onToggle={() => {}} onChange={() => {}} onRemove={() => {}} onMove={() => {}} {...props} />,
  );
  const problem = (key: string) => errorsByPath([{ path: `screens.0.fields.0.${key}`, message: "Something to fix" }]);

  it("shows a closed question as one line that still says what is wrong", () => {
    const html = row({ errors: problem("label") });
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Your city");
    expect(html).toContain("Something to fix");
    expect(html).not.toContain("<input");
  });

  it("keeps More options closed until something in it is set or wrong", () => {
    expect(row({ open: true })).not.toContain("fieldIdHint");
    expect(row({ open: true, field: { id: "city", type: "short_text", label: "Your city", max: 40 } })).toContain("fieldIdHint");
    const wrong = row({ open: true, errors: problem("id") });
    expect(wrong).toContain("fieldIdHint");
    expect(wrong.split("Something to fix").length - 1).toBe(1);
  });

  it("offers every field type once under Add question, and nothing to add when read-only", () => {
    expect(QUESTION_GROUPS.flatMap((g) => g.types).sort()).toEqual([...FORM_FIELD_TYPES].sort());
    const list = (readOnly: boolean) => renderToStaticMarkup(
      <QuestionList fields={definition.screens[0].fields} path="screens.0" errors={new Map()} readOnly={readOnly} customFields={[]}
        createField={(type) => ({ id: type, type, label: type })} onChange={() => {}} onRestructure={() => {}} />,
    );
    expect(list(false)).toContain("addQuestion");
    expect(list(true)).not.toContain("addQuestion");
    expect(list(true)).toContain("Label opt_in");
  });

  it("lists id errors on display fields, which have no ID input (R13)", () => {
    const heading = { id: "heading", type: "heading" as const, label: "Welcome" };
    const errors = errorsByPath([{ path: "screens.1.fields.0.id", message: 'Field ID "heading" is already used' }]);
    const html = renderToStaticMarkup(
      <FieldEditor
        field={heading}
        path="screens.1.fields.0"
        errors={errors}
        readOnly={false}
        customFields={[]}
        isFirst
        isLast
        open
        onToggle={() => {}}
        onChange={() => {}}
        onRemove={() => {}}
        onMove={() => {}}
      />,
    );
    expect(html).toContain("Field ID &quot;heading&quot; is already used");
    // The message appears once (no hidden ID input also rendering it).
    expect(html.split("is already used").length - 1).toBe(1);
  });
});
