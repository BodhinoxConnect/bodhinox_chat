"use client";

/** The owner's own CSS for a section. What is typed goes into the draft only once all of it can be used (shop-css.ts), so the draft can always be saved. */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { OWN_CSS_MAX, parseOwnCss, tidyCss } from "@/lib/commerce/shop-css";
import { useBuilder } from "./builder-context";
import { Field } from "./builder-fields";

/** Text that cannot be used yet, by its section: it is still there after another part was looked at. */
const unfinished = new Map<string, string>();

export function CssInput({ section, value, onChange }: { section: string; value: string | null; onChange: (css: string | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const [typed, setTyped] = useState<string | null>(() => unfinished.get(section) ?? null);
  const id = `${section}-own-css`, [problem] = typed === null ? [] : parseOwnCss(typed).problems;
  const type = (text: string) => {
    setTyped(text);
    if (parseOwnCss(text).problems.length) { unfinished.set(section, text); return; }
    unfinished.delete(section);
    onChange(tidyCss(text) || null);
  };
  return (
    <Field id={id} label={t("ownCss.title")} hint={t("ownCss.hint")}>
      <Textarea id={id} rows={8} disabled={!canEdit} spellCheck={false} autoCapitalize="none" autoCorrect="off" placeholder="button:hover { transform: translateY(-2px); }" className="font-mono text-xs [overflow-wrap:anywhere]"
        value={typed ?? value ?? ""} aria-invalid={!!problem || undefined} aria-describedby={problem ? `${id}-problem` : undefined} onChange={(e) => type(e.target.value)} onBlur={() => { if (!problem) setTyped(null); }} />
      {problem && (
        <div id={`${id}-problem`} role="status" className="space-y-1 text-xs">
          <p className="text-destructive [overflow-wrap:anywhere]">{t(`ownCss.why.${problem.code}`, { line: problem.line, word: problem.word, of: problem.of ?? "", max: OWN_CSS_MAX })}</p>
          <p className="text-muted-foreground">{t("ownCss.unused")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => { unfinished.delete(section); setTyped(null); }}><RotateCcw />{t("ownCss.back")}</Button>
        </div>
      )}
    </Field>
  );
}
