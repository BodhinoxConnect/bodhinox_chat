"use client";

/** The owner's own CSS for a section. What is typed goes into the draft only once all of it can be used (shop-css.ts); until then it waits (builder-unfinished.ts). */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { OWN_CSS_MAX, parseOwnCss, tidyCss } from "@/lib/commerce/shop-css";
import type { ShopSection } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { Field } from "./builder-fields";
import { keepUnfinished, unfinishedKey, unfinishedOf, useUnfinished } from "./builder-unfinished";

/** `used`: the CSS is drawn in this section (takesOwnCss). Where it is not, what was written stays to be read or removed. */
export function CssInput({ section, used, onChange }: { section: ShopSection; used: boolean; onChange: (css: string | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  useUnfinished();
  const value = section.style?.css ?? null, key = unfinishedKey(section, "css"), waiting = unfinishedOf(key, value);
  /** Text that is used but is not tidy yet, while it is being typed. */
  const [typed, setTyped] = useState<string | null>(null);
  const id = `${section.id}-own-css`, [problem] = waiting === null ? [] : parseOwnCss(waiting).problems;
  const type = (text: string) => {
    const wrong = parseOwnCss(text).problems.length > 0;
    keepUnfinished(key, wrong ? text : null, value);
    setTyped(wrong ? null : text);
    if (!wrong) onChange(tidyCss(text) || null);
  };
  if (!used) return (
    <Field id={id} label={t("ownCss.title")}>
      <Textarea id={id} rows={4} readOnly value={value ?? ""} aria-describedby={`${id}-off`} className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]" />
      <p id={`${id}-off`} className="text-xs text-muted-foreground">{t("ownCss.off")}</p>
      <Button type="button" size="sm" variant="outline" disabled={!canEdit} onClick={() => { keepUnfinished(key, null, value); onChange(null); }}><Trash2 />{t("ownCss.remove")}</Button>
    </Field>
  );
  return (
    <Field id={id} label={t("ownCss.title")} hint={t("ownCss.hint")}>
      <Textarea id={id} rows={8} disabled={!canEdit} spellCheck={false} autoCapitalize="none" autoCorrect="off" placeholder="button:hover { transform: translateY(-2px); }" className="font-mono text-xs [overflow-wrap:anywhere]"
        value={waiting ?? typed ?? value ?? ""} aria-invalid={!!problem || undefined} aria-describedby={problem ? `${id}-problem` : undefined} onChange={(e) => type(e.target.value)} onBlur={() => setTyped(null)} />
      {problem && (
        <div id={`${id}-problem`} role="status" className="space-y-1 text-xs">
          <p className="text-destructive [overflow-wrap:anywhere]">{t(`ownCss.why.${problem.code}`, { line: problem.line, word: problem.word, of: problem.of ?? "", max: OWN_CSS_MAX })}</p>
          <p className="text-muted-foreground">{t("ownCss.unused")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => keepUnfinished(key, null, value)}><RotateCcw />{t("ownCss.back")}</Button>
        </div>
      )}
    </Field>
  );
}
