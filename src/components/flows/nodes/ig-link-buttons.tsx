"use client";

/**
 * Instagram-only link buttons on a "Buttons" step (`send_buttons.link_buttons`):
 * each opens an https link and does not continue the flow (a link tap never
 * reaches the webhook or opens the 24-hour window). Reply buttons plus link
 * buttons stay within Instagram's 3 per message. Shown only in an Instagram
 * flow; a WhatsApp flow never carries them.
 * left-c: a link can be filled from one of the workspace's live web forms (NEXT_PUBLIC_WEB_FORMS_ENABLED).
 */

import { useEffect, useState } from "react";

import { Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { listWebForms, type WebFormSummary } from "@/components/web-forms/web-form-api";
import { webFormsUiEnabled } from "@/lib/web-forms/config";
import { INSTAGRAM_LIMITS, validHttpsUrl } from "@/lib/instagram/graph-limits";
import { addLinkButton, canAddButton, clipChars, MAX_BUTTONS, readLinkButtons, type LinkButton } from "./ig-node-config";

type PickableForm = Pick<WebFormSummary, "id" | "name"> & { url: string };

/** The forms a visitor can open now. */
export const pickableForms = (forms: readonly WebFormSummary[]): PickableForm[] =>
  forms.flatMap((f) => (f.status === "live" && f.url ? [{ id: f.id, name: f.name, url: f.url }] : []));

/** Link `index` opens the form; its name becomes the title only when there is none yet. */
export const withWebForm = (links: readonly LinkButton[], index: number, form: PickableForm): LinkButton[] =>
  links.map((l, j) => (j === index ? { title: l.title.trim() ? l.title : clipChars(form.name, INSTAGRAM_LIMITS.buttonTitleChars), url: form.url } : l));

/** The workspace's live forms, read once; empty (no picker) with the switch off or when they cannot be read. */
function usePickableForms(wanted: boolean): PickableForm[] {
  const [forms, setForms] = useState<PickableForm[]>([]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    listWebForms().then((all) => { if (live) setForms(pickableForms(all)); }, () => undefined);
    return () => { live = false; };
  }, [wanted]);
  return forms;
}

/** "Insert a web form" under one link; nothing without forms. */
export function WebFormPicker({ forms, onPick }: { forms: readonly PickableForm[]; onPick: (form: PickableForm) => void }) {
  const t = useTranslations("Flows.nodes.buttons");
  if (!forms.length) return null;
  return (
    <OptionSelect fit value="" aria-label={t("insertWebForm")}
      onValueChange={(id) => { const form = forms.find((f) => f.id === id); if (form) onPick(form); }}
      options={[{ value: "", label: t("insertWebForm") }, ...forms.map((f) => ({ value: f.id, label: f.name }))]} />
  );
}

export function IgLinkButtons({ value, replyButtons, onChange, onPickForm, removeLabel, help }: {
  value: unknown;
  /** How many reply buttons the step has (they share the 3-button limit). */
  replyButtons: number;
  onChange: (links: LinkButton[] | undefined) => void;
  /** A web form was inserted (the step then counts taps, which is what makes the link personal). */
  onPickForm?: () => void;
  removeLabel: string;
  /** The note under the links; without it Instagram's. */
  help?: string;
}) {
  const tb = useTranslations("Flows.nodes.buttons");
  const tc = useTranslations("Flows.nodes.card");
  const links = readLinkButtons(value);
  const forms = usePickableForms(webFormsUiEnabled() && links.length > 0);
  const set = (next: LinkButton[]) => onChange(next.length ? next : undefined);
  return (
    <fieldset>
      <legend className="text-muted-foreground mb-1 block text-xs">{tb("linkButtons")}</legend>
      <div className="flex flex-col gap-2">
        {links.map((link, i) => {
          const bad = link.url !== "" && !validHttpsUrl(link.url);
          return (
            <div key={i} className="border-border bg-muted/40 grid grid-cols-1 gap-2 rounded-md border p-2 md:grid-cols-[1fr_1.5fr_auto]">
              <Input value={link.title} aria-label={tc("buttonTitle")} placeholder={tc("buttonTitle")} className="bg-muted"
                onChange={(e) => set(links.map((l, j) => (j === i ? { ...l, title: clipChars(e.target.value, INSTAGRAM_LIMITS.buttonTitleChars) } : l)))} />
              <div>
                <Input type="url" inputMode="url" value={link.url} aria-label={tc("buttonUrl")} placeholder="https://" className="bg-muted"
                  aria-invalid={bad || undefined} maxLength={INSTAGRAM_LIMITS.urlChars}
                  onChange={(e) => set(links.map((l, j) => (j === i ? { ...l, url: e.target.value.trim() } : l)))} />
                {bad && <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-400">{tc("urlInvalid")}</p>}
                {forms.length > 0 && (
                  <div className="mt-1">
                    <WebFormPicker forms={forms} onPick={(form) => { set(withWebForm(links, i, form)); onPickForm?.(); }} />
                  </div>
                )}
              </div>
              <Button type="button" variant="ghost" size="sm" aria-label={removeLabel} onClick={() => set(links.filter((_, j) => j !== i))}
                className="text-red-600 dark:text-red-400 hover:bg-red-500/10 hover:text-red-700 dark:hover:text-red-300">
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>
      {canAddButton(replyButtons, links.length) ? (
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => set(addLinkButton(links, replyButtons))}>
          <Plus className="mr-1 h-3.5 w-3.5" />{tb("addLinkButton")}
        </Button>
      ) : (
        <p className="text-muted-foreground mt-1 text-[10px]">{tb("maxButtons", { max: MAX_BUTTONS })}</p>
      )}
      <p className="text-muted-foreground mt-1 text-[10px]">{help ?? tb("linkButtonsHelp")}</p>
    </fieldset>
  );
}
