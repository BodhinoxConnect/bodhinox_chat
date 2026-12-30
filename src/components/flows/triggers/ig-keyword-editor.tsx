"use client";

/**
 * Keyword chips plus a match mode (as chips: "is" / "contains", and for
 * comments the v3.3-a ones; an empty `modes` shows none) for the Instagram triggers. Enter, a comma or leaving the field adds what was
 * typed; at most 50 keywords of 100 characters (addKeywords).
 */

import { useState } from "react";
import { X } from "lucide-react";
import { useTranslations } from "next-intl";

import { IG_TRIGGER_LIMITS, type IgCommentKeywordMode, type IgKeywordMode } from "@/lib/flows/types";
import { addKeywords } from "./ig-trigger-config";
import { MatchModeChips } from "./match-mode-chips";

const IG_MATCH_MODES: readonly IgKeywordMode[] = ["exact", "contains"];

const chip = "inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs";

export function IgKeywordEditor<M extends IgCommentKeywordMode = IgKeywordMode>({ id, label, help, error, keywords, mode, modes = IG_MATCH_MODES as readonly M[], onChange }: {
  id: string;
  label: string;
  help?: string;
  /** Shown in place of the help, as a problem with what is chosen. */
  error?: string;
  keywords: string[];
  mode: M;
  modes?: readonly M[];
  onChange: (next: { keywords: string[]; mode: M }) => void;
}) {
  const tb = useTranslations("Flows.builder");
  const t = useTranslations("Flows.triggers.igComment");
  const [draft, setDraft] = useState("");
  const full = keywords.length >= IG_TRIGGER_LIMITS.keywords;
  const add = (text = draft) => {
    const next = addKeywords(keywords, text);
    if (next.length !== keywords.length) onChange({ keywords: next, mode });
    setDraft("");
  };
  return (
    <div>
      <label htmlFor={id} className="text-muted-foreground mb-1 block text-xs">{label}</label>
      <div className="border-border bg-muted flex flex-wrap items-center gap-1.5 rounded-md border p-1.5">
        {keywords.map((k) => (
          <span key={k} className={chip}>
            {k}
            <button type="button" className="-me-1 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary" aria-label={tb("removeKeyword", { keyword: k })}
              onClick={() => onChange({ keywords: keywords.filter((x) => x !== k), mode })}>
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          disabled={full}
          aria-describedby={full || error || help ? `${id}-help` : undefined}
          aria-invalid={error ? true : undefined}
          maxLength={IG_TRIGGER_LIMITS.keywordChars + 1}
          onChange={(e) => (e.target.value.endsWith(",") ? add(e.target.value) : setDraft(e.target.value))}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          onBlur={() => add()}
          placeholder={keywords.length ? "" : tb("keywordsPlaceholder")}
          className="min-w-24 flex-1 bg-transparent px-1 text-sm outline-none"
        />
      </div>
      {modes.length > 0 && <div className="mt-1.5">
        {/* Instagram's matcher always compares lower-cased text (comment-matching.ts). */}
        <MatchModeChips modes={modes} value={mode} label={t("matchMode")} ignoresCase
          onChange={(m) => onChange({ keywords, mode: m })} />
      </div>}
      {full ? (
        <p id={`${id}-help`} className="mt-1 text-[10px] text-amber-700 dark:text-amber-400">{t("tooManyKeywords", { max: IG_TRIGGER_LIMITS.keywords })}</p>
      ) : error ? (
        <p id={`${id}-help`} role="status" className="mt-1 text-xs text-amber-700 dark:text-amber-400">{error}</p>
      ) : help ? (
        <p id={`${id}-help`} className="text-muted-foreground mt-1 text-[10px]">{help}</p>
      ) : null}
    </div>
  );
}
